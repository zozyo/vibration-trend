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
3. Level curve: a time-windowed upper-mode median of log values, so recurring
   low and high operating levels collapse onto the operating level while
   glitches and restart transients are smoothed away.
4. Opening band: the trimmed opening level plus a tolerance.  The onset is
   where the curve leaves that band for good (a step or a rise) or first
   leaves it (a spike).
5. Shape: opening level against peak and tail level decides no_change,
   spike_recovery, or a persistent move; for a persistent rise, whether the
   last third of the post-onset stretch still climbs decides sustained_rise
   vs step_stable.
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
OPEN_Q = 0.25                   # share of the curve used for the opening level
TAIL_Q = 0.20                   # ... and for the tail level
TRIM = 0.25                     # trim for those levels
TOL_LO, TOL_HI, TOL_REL = 0.07, 0.15, 0.30   # opening-band tolerance
BAND_CUT = 0.25                 # 10-90% band / span: step vs rise
BAND_REL = 0.35                 # 10-90% band / time left after onset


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
    if g < FLOOR_GAP or k > FLOOR_SHARE * n:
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


def build_curve(ta, ya, cap=600):
    """Operating-level curve on a time window, at up to `cap` positions."""
    n = len(ya)
    if n <= cap:
        pos = list(range(n))
    else:
        pos = [round(i * (n - 1) / (cap - 1)) for i in range(cap)]
    win = max((ta[-1] - ta[0]) / 40.0, 0.75)
    ts, ls = [], []
    for i in pos:
        x = ta[i]
        w = win
        for _ in range(8):
            a = bisect.bisect_left(ta, x - w)
            b = bisect.bisect_right(ta, x + w)
            if b - a >= 7 or w > ta[-1] - ta[0]:
                break
            w *= 1.8
        if b - a < 3:
            a, b = max(0, i - 1), min(n, i + 2)
        ts.append(x)
        ls.append(op_level(ya[a:b]))
    sm = ls[:]
    for j in range(1, len(ls) - 1):
        sm[j] = med(ls[j - 1:j + 2])
    return ts, sm


# ---------------------------------------------------------------- onset

def cross_time(ts, ls, k, level):
    """Time the curve crosses `level` going into index k."""
    if k <= 0:
        return ts[0]
    if k >= len(ls):
        return ts[-1]
    y0, y1 = ls[k - 1], ls[k]
    if y1 == y0:
        return ts[k]
    f = (level - y0) / (y1 - y0)
    return ts[k - 1] + min(1.0, max(0.0, f)) * (ts[k] - ts[k - 1])


def first_exit(ls, level, above, hold=2):
    """First index outside `level` in the given direction, kept for `hold`."""
    n = len(ls)
    pred = (lambda y: y > level) if above else (lambda y: y < level)
    for k in range(n):
        if pred(ls[k]) and all(pred(y) for y in ls[k:k + hold]):
            return k
    return None


def first_permanent(ts, ls, hi, lo, above):
    """First sustained departure that is never given back afterwards."""
    n = len(ls)
    for k in range(n):
        if above:
            if ls[k] <= hi:
                continue
            if min(ls[k:]) <= lo:
                continue
        else:
            if ls[k] >= lo:
                continue
            if max(ls[k:]) >= hi:
                continue
        return k
    return None


def band_days(ts, ls, k, head, tail):
    """Days from the onset to the 90% crossing of the move head -> tail."""
    d = tail - head
    if abs(d) < 1e-9:
        return None
    hi = head + 0.9 * d
    j = next((i for i in range(k, len(ls))
              if (ls[i] >= hi if d > 0 else ls[i] <= hi)), None)
    if j is None:
        return None
    return abs(cross_time(ts, ls, j, hi) - ts[k])


# ---------------------------------------------------------------- confirmation

def confirm(ta, onset, label, ls):
    """The brief's confirmation gates."""
    i = bisect.bisect_left(ta, onset)
    pre, post = ta[:i], ta[i:]
    if len(pre) < MIN_PRE_N or pre[-1] - pre[0] < MIN_PRE_SPAN:
        return False
    if len(post) < MIN_POST_N or post[-1] - post[0] < MIN_POST_SPAN:
        return False
    if label == "spike_recovery":
        j = bisect.bisect_left(ta, onset)
        pre_l = med(ls[:max(3, j)]) if j else ls[0]
        seg = ls[j:] or ls[-1:]
        peak = max(seg)
        tail = med(seg[-max(3, len(seg) // 4):])
        if peak - pre_l < EFFECT:
            return False
        if peak - tail < SPIKE_RECOVER * (peak - pre_l):
            return False
    return True


def tail_shape(ta, onset):
    """(post count, post span, days from the tail midpoint to the end)."""
    i = bisect.bisect_left(ta, onset)
    post = ta[i:]
    if not post:
        return 0, 0.0, 0.0
    mid = 0.5 * (ta[i - 1] + ta[i]) if i else ta[0]
    return len(post), post[-1] - post[0], ta[-1] - mid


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

    ts, ls = build_curve(ta, ya)
    G = len(ls)
    if G < 8:
        return "insufficient_data", None

    qo = max(3, int(OPEN_Q * G))
    qe = max(3, int(TAIL_Q * G))
    open_ = tmed(ls[:qo])
    end = tmed(ls[-qe:])
    peak, trough = max(ls), min(ls)
    move, up, dn = end - open_, peak - open_, open_ - trough
    scale = max(abs(move), up, dn)
    if scale < EFFECT:
        return "no_change", None

    tol = min(TOL_HI, max(TOL_LO, TOL_REL * scale))
    hi, lo = open_ + tol, open_ - tol

    # Shape first: it decides which edge of the band places the onset.
    if up >= EFFECT and peak - end >= SPIKE_RECOVER * up:
        label = "spike_recovery"
    elif move >= EFFECT:
        label = "sustained_rise"
    else:
        label = "step_stable"

    if move < 0 and label == "step_stable":
        k = first_permanent(ts, ls, hi, lo, False)
        onset = cross_time(ts, ls, k, lo) if k is not None else None
    else:
        k = first_permanent(ts, ls, hi, lo, True)
        if label == "spike_recovery":
            k = first_exit(ls, hi, True)
        onset = cross_time(ts, ls, k, hi) if k is not None else None
    if onset is None:
        return "no_change", None

    if label == "sustained_rise":
        head = tmed(ls[:k]) if k >= 4 else open_
        tail = tmed(ls[k:]) if G - k >= 4 else end
        w = band_days(ts, ls, k, head, tail)
        left = ts[-1] - onset
        if w is not None and left > 0 and w <= BAND_CUT * (ts[-1] - ts[0]) \
                and w <= BAND_REL * left:
            label = "step_stable"

    onset = min(max(onset, ta[0]), ta[-1])
    if confirm(ta, onset, label, ls):
        return label, onset

    # Unconfirmed.  A clear departure only in the last few readings is rule C;
    # the band between rule C and confirmation is ambiguous either way.
    cnt, pspan, gap = tail_shape(ta, onset)
    if 2 <= cnt <= RULE_C_MAX and gap < RULE_C_DAYS:
        return "insufficient_data", None
    if cnt == MIN_POST_N or RULE_C_DAYS <= pspan < MIN_POST_SPAN:
        return "insufficient_data", None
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
