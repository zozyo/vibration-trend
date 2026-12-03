#!/usr/bin/env python3
"""Vibration trend classification and onset estimation.

Reads every <id>.in under MAKEFUN_INPUT_DIR and writes <id>.out under
MAKEFUN_OUTPUT_DIR with {"label": ..., "onset_time": ...}.

Pipeline
--------
1. Floor detection: inactive periods log a tight low cluster far below the
   operating level.  Those readings are dropped; the rest are "active".
2. Rules A/B: too few active readings, or too short an active span, is
   insufficient_data before any shape analysis.
3. Level curve: a running upper-mode median of log values over a reading
   window, so recurring low/high operating levels collapse onto the operating
   level while glitches and restart transients are smoothed away.
4. Shape: the opening level against the tail level, the peak and the trough
   decides no_change, spike_recovery, or a persistent move.  A persistent move
   that is still climbing in the last quarter is a sustained_rise; one that has
   flattened out is a step_stable.
5. Onset: the first active reading of the new regime, taken from a narrow
   local level so a gap or a ramp does not smear it.
6. Confirmation: the brief's reading-count and span gates, rule C, and the
   C/confirmation ambiguity band.
"""

import bisect
import json
import math
import os

FLOOR_GAP = math.log(4.0)       # low cluster must sit this far below the rest
FLOOR_SPREAD = math.log(7.0)    # ... and be this tight
FLOOR_SHARE = 0.60              # ... and be at most this share of readings
FLOOR_RATIO = 0.35              # top of the low cluster vs the median above
OP_GAP = math.log(2.0)          # bimodal split inside a window

MIN_ACTIVE = 15                 # rule A
MIN_SPAN = 14.0                 # rule B
MIN_PRE_N = 6                   # confirmation: readings before onset
MIN_PRE_SPAN = 10.0             # ... spanning this long
MIN_POST_N = 7                  # confirmation: readings at/after onset
MIN_POST_SPAN = 14.0            # ... spanning this long
RULE_C_MAX = 5                  # rule C: at most this many tail readings
RULE_C_DAYS = 7.0               # ... this close to the end

EFFECT = 0.14                   # log move that counts as a change
SPIKE_RECOVER = 0.45            # share of the excursion given back
SPIKE_DAYS = 2.0                # spike elevation must last this long
SPIKE_READS = 3                 # ... over at least this many readings
RISE_SHARE = 0.08               # last-quarter climb / move: rise vs step
OPEN_Q = 0.25                   # share of the curve used for the opening level
TAIL_Q = 0.10                   # ... and for the tail level
TRIM = 0.25                     # trim for those levels


# ---------------------------------------------------------------- statistics

def med(a):
    s = sorted(a)
    n = len(s)
    if n == 0:
        return float("nan")
    return s[n // 2] if n & 1 else 0.5 * (s[n // 2 - 1] + s[n // 2])


def mad(a, m=None):
    if m is None:
        m = med(a)
    return med([abs(x - m) for x in a])


def tmed(a, trim=TRIM):
    """Median of the middle (1 - 2*trim) share, robust to brief transients."""
    s = sorted(a)
    n = len(s)
    lo = int(trim * n)
    hi = n - lo
    return med(s[lo:hi]) if hi > lo else med(s)


def slope(xs, ys):
    n = len(xs)
    mx = sum(xs) / n
    my = sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 0.0:
        return 0.0
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx


# ------------------------------------------------------------ floor / levels

def detect_floor(vals):
    """Return the floor amplitude, or None when the series has no floor."""
    n = len(vals)
    if n < 12:
        return None
    lv = sorted(math.log(x) for x in vals)
    best = None
    for k in range(2, n - 1):
        g = lv[k] - lv[k - 1]
        if best is None or g > best[0]:
            best = (g, k)
    g, k = best
    if g < FLOOR_GAP or k > FLOOR_SHARE * n or k < 3:
        return None
    lo, hi = lv[:k], lv[k:]
    if lo[-1] - lo[0] > FLOOR_SPREAD:
        return None
    if math.exp(lo[-1]) > FLOOR_RATIO * math.exp(med(hi)):
        return None
    return math.exp(0.5 * (lv[k - 1] + lv[k]))


def op_level(lv):
    """Median of the upper mode of a log-value window."""
    s = sorted(lv)
    n = len(s)
    if n < 4:
        return s[n // 2]
    lo_k = max(1, int(0.15 * n))
    hi_k = min(n - 2, int(0.85 * n))
    if hi_k < lo_k:
        return s[n // 2]
    best = (-1.0, lo_k)
    for k in range(lo_k, hi_k + 1):
        g = s[k] - s[k - 1]
        if g > best[0]:
            best = (g, k)
    if best[0] >= OP_GAP:
        upper = s[best[1]:]
        return upper[len(upper) // 2]
    return s[n // 2]


def level_curve(ya, k):
    """Upper-mode median over a +/- k/2 reading window, then a 3-point median."""
    n = len(ya)
    h = k // 2
    out = []
    for i in range(n):
        a = max(0, i - h)
        b = min(n, i + h + 1)
        out.append(op_level(ya[a:b]))
    sm = out[:]
    for j in range(1, n - 1):
        sm[j] = med(out[j - 1:j + 2])
    return sm


def thin(ta, ls, cap=600):
    """Subsample a per-reading curve to at most `cap` positions."""
    n = len(ls)
    if n <= cap:
        return ta, ls
    pos = [round(i * (n - 1) / (cap - 1)) for i in range(cap)]
    return [ta[i] for i in pos], [ls[i] for i in pos]


# ---------------------------------------------------------------- onset

def first_elevated(nl, level, above, hold=2):
    """First index outside `level` in the given direction, kept for `hold`."""
    n = len(nl)
    pred = (lambda y: y > level) if above else (lambda y: y < level)
    for i in range(n):
        if pred(nl[i]) and all(pred(y) for y in nl[i:i + hold]):
            return i
    return None


def first_permanent(nl, level, above):
    """First index outside `level` that is never given back afterwards."""
    n = len(nl)
    for i in range(n):
        if above:
            if nl[i] <= level or min(nl[i:]) <= level:
                continue
        else:
            if nl[i] >= level or max(nl[i:]) >= level:
                continue
        return i
    return None


def run_span(ta, nl, level, above):
    """(readings, days) of the run outside `level` that contains the peak."""
    pred = (lambda y: y > level) if above else (lambda y: y < level)
    idx = [i for i in range(len(nl)) if pred(nl[i])]
    if not idx:
        return 0, 0.0
    return len(idx), ta[idx[-1]] - ta[idx[0]]


# ---------------------------------------------------------------- confirmation

def confirm(ta, onset, label, nl):
    i = bisect.bisect_left(ta, onset)
    pre, post = ta[:i], ta[i:]
    if len(pre) < MIN_PRE_N or pre[-1] - pre[0] < MIN_PRE_SPAN:
        return False
    if len(post) < MIN_POST_N or post[-1] - post[0] < MIN_POST_SPAN:
        return False
    if label == "spike_recovery":
        j = bisect.bisect_left(ta, onset)
        pre_l = med(nl[:max(3, j)]) if j else nl[0]
        seg = nl[j:] or nl[-1:]
        if max(seg) - pre_l < EFFECT:
            return False
        if max(seg) - med(seg[-max(3, len(seg) // 4):]) < \
                SPIKE_RECOVER * (max(seg) - pre_l):
            return False
    return True


def rule_c(ta, onset):
    """A clear upward departure only in the last few readings."""
    i = bisect.bisect_left(ta, onset)
    post = ta[i:]
    if not (2 <= len(post) <= RULE_C_MAX):
        return False
    mid = 0.5 * (ta[i - 1] + ta[i]) if i else ta[0]
    return ta[-1] - mid < RULE_C_DAYS


# ---------------------------------------------------------------- analysis

def analyze(t, v):
    n = len(t)
    if n < 4:
        return "insufficient_data", None

    floor = detect_floor(v)
    act = [(a, b) for a, b in zip(t, v) if floor is None or b > floor]
    if len(act) < MIN_ACTIVE:                 # rule A
        return "insufficient_data", None
    ta = [a for a, _ in act]
    ya = [math.log(b) for _, b in act]
    if ta[-1] - ta[0] < MIN_SPAN:             # rule B
        return "insufficient_data", None

    na = len(ya)
    ls = level_curve(ya, max(9, min(41, na // 6)))
    nl = level_curve(ya, 5)
    ts, cs = thin(ta, ls)
    G = len(cs)
    if G < 8:
        return "insufficient_data", None

    resid = [ya[i] - ls[i] for i in range(na)]
    sig = 1.4826 * mad(resid)

    qo = max(3, int(OPEN_Q * G))
    qe = max(3, int(TAIL_Q * G))
    open_ = tmed(cs[:qo])
    tail = tmed(cs[-qe:])
    peak, trough = max(cs), min(cs)
    mv, up, dn = tail - open_, peak - open_, open_ - trough
    scale = max(abs(mv), up, dn)
    if scale < EFFECT:
        return "no_change", None

    if up >= EFFECT and peak - tail >= SPIKE_RECOVER * up:
        label = "spike_recovery"
    elif mv >= EFFECT:
        label = "sustained_rise"
    elif dn >= EFFECT and tail <= open_ - 0.3 * dn:
        label = "step_stable"
    elif up >= EFFECT and peak - tail >= 0.7 * up:
        label = "spike_recovery"
    else:
        return "no_change", None

    tol = max(0.08 * scale, 2.0 * sig, 1e-3)
    hi, lo = open_ + tol, open_ - tol

    if label == "sustained_rise":
        L = max(4, G // 4)
        climb = slope(ts[-L:], cs[-L:]) * (ts[-1] - ts[-L])
        if climb < RISE_SHARE * max(mv, up):
            label = "step_stable"

    if label == "spike_recovery":
        i0 = first_elevated(nl, hi, True)
    elif label == "step_stable" and mv < 0:
        i0 = first_permanent(nl, lo, False)
    else:
        i0 = first_permanent(nl, hi, True)
    if i0 is None:
        return "no_change", None
    onset = ta[i0]

    if label == "spike_recovery":
        cnt, days = run_span(ta, nl, hi, True)
        if cnt < SPIKE_READS or days < SPIKE_DAYS:
            return "no_change", None

    onset = min(max(onset, ta[0]), ta[-1])
    if confirm(ta, onset, label, nl):
        return label, onset

    # Unconfirmed: rule C, the C/confirmation ambiguity band, or too little
    # evidence either way.  All of them are insufficient_data.
    return "insufficient_data", None


# ---------------------------------------------------------------- driver

def solve(text):
    d = json.loads(text)
    label, onset = analyze(d["timestamps"], d["values"])
    if onset is None:
        return {"label": label, "onset_time": None}
    return {"label": label, "onset_time": round(onset, 4)}


def main():
    src = os.environ.get("MAKEFUN_INPUT_DIR", "/input")
    dst = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    os.makedirs(dst, exist_ok=True)
    for name in sorted(os.listdir(src)):
        if not name.endswith(".in"):
            continue
        with open(os.path.join(src, name), "r", encoding="utf-8") as fh:
            out = solve(fh.read())
        with open(os.path.join(dst, name[:-3] + ".out"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main()
