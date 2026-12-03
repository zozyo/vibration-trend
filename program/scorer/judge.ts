// The house tests scorer's judgement (code-tests-01, and every code bounty graded on a test pack: a pack
// program/v1 harness, contracts/competition.ts ProgramHarness.pack, is scored by this directory, sealed by
// its scorer_sha256). Pure: no file is read here; main.ts reads them and writes what this decides.
//
// /reference/manifest.json is the phase's reference manifest (server/proposals/packs.ts
// PackReferenceManifest, agent-fun/pack-reference/v1): the phase, the comparison {mode, abs_tol?,
// rel_tol?}, the runtimes and the phase's cases [{id, points, time_cap_ms}]. parseManifest holds it to
// that shape (this directory carries no dependency, so no zod): anything else is the pack's fault, and
// main.ts exits 1 (a scorer fault, never the entry's).
//
// compareOutput is server/proposals/packs.ts comparePackOutput ported mode for mode, its verdicts word for
// word (tests/unit/grader-code-tests-scorer.test.ts holds the two to the same verdict over the same
// fixtures, and over a fuzz):
//   exact     the bytes, equal
//   lines     UTF-8 (an output that is not valid UTF-8 fails), a leading BOM dropped, CRLF and a lone CR
//             read as LF, each line's trailing whitespace (tab, vertical tab, form feed, space) and the
//             trailing empty lines ignored
//   tokens    UTF-8 and the BOM as for lines, then the whitespace-separated tokens, equal
//   float     tokens as for tokens, as many of them; where the reference's token is a decimal number the
//             output's must be one too, within abs_tol or within rel_tol x |reference| (each default 0),
//             NaN and an overflow never; every other token equal
//   checker   not here: main.ts runs the checker (checkerVerdict reads its exit)
// A missing output fails its case in every mode, and no verdict quotes the reference.
//
// It never builds an array the size of a file: lines and tokens are walked one at a time over the
// decoded text (lineRanges, tokenRanges), and trailing whitespace is trimmed by a backward scan, never a
// regular expression, so a 64 MiB line, 64 Mi empty lines or 32 Mi one-letter tokens cost time linear
// in their size and memory for the text alone.
//
// What the scorer writes (scoresOf, checksOf):
//   scores.json   {score, passed, tests_passed, tests_total}: score the sum of the passing cases' points,
//                 passed 1 when the phase has cases and every one passes (else 0: the gate column a pack
//                 harness's gate names), tests_passed and tests_total the counts
//   checks.json   one row per case, in the manifest's order (grader/program-scores.ts ScorerCheck): key
//                 the case id, title "case <id>", points its points, earned them or 0, pass, and when it
//                 fails the verdict's words as detail; no file for a phase with no case

export const REFERENCE_FORMAT = 'agent-fun/pack-reference/v1';
export const COMPARE_MODES = ['exact', 'lines', 'tokens', 'float', 'checker'] as const;
export type CompareMode = (typeof COMPARE_MODES)[number];
export const PHASES = ['dev', 'final'] as const;
export const RUNTIMES = ['node22', 'python3.13'] as const;
/** A case id: what <id>.in and <id>.out are named by (server/proposals/packs.ts PACK_CASE_ID_RE). */
export const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The most points one case carries (packs.ts PACK_POINTS_TOTAL). */
export const MAX_POINTS = 100;
/** A checker's time on one case before it is a checker fault (packs.ts PACK_CHECKER_TIMEOUT_MS). */
export const CHECKER_TIMEOUT_MS = 10_000;
/** The most stderr a checker may write before it is a checker fault (the pack build's checker driver's). */
export const CHECKER_MAX_STDERR = 65_536;

export interface Compare {
  mode: CompareMode;
  abs_tol?: number;
  rel_tol?: number;
}

export interface Case {
  id: string;
  points: number;
  time_cap_ms: number;
}

export interface ReferenceManifest {
  format: typeof REFERENCE_FORMAT;
  phase: (typeof PHASES)[number];
  objective: string;
  compare: Compare;
  runtimes: string[];
  cases: Case[];
}

/** What one comparison found: whether the output passes, and why not (never quoting the reference). */
export interface Verdict {
  pass: boolean;
  why: string | null;
}

/** manifest.json is not a reference manifest: the pack's fault. */
export class ManifestError extends Error {
  constructor(message: string) {
    super(`manifest.json ${message}`);
    this.name = 'ManifestError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Only the keys `allowed`, each at most once (JSON.parse keeps the last of a repeated key: nothing to see there). */
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ManifestError(`${where} has ${JSON.stringify(k)}, which a reference manifest does not`);
}

/** A reference manifest from its JSON text, held to PackReferenceManifest's shape. Throws ManifestError. */
export function parseManifest(text: string): ReferenceManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ManifestError(`is not JSON: ${(err as Error).message}`);
  }
  if (!isRecord(raw)) throw new ManifestError('is not a JSON object');
  onlyKeys(raw, ['format', 'phase', 'objective', 'compare', 'runtimes', 'cases'], '(root)');
  if (raw.format !== REFERENCE_FORMAT) throw new ManifestError(`format is ${JSON.stringify(raw.format)}, not ${REFERENCE_FORMAT}`);
  if (!(PHASES as readonly unknown[]).includes(raw.phase)) throw new ManifestError(`phase is ${JSON.stringify(raw.phase)}, not dev or final`);
  if (typeof raw.objective !== 'string' || raw.objective === '') throw new ManifestError('objective is not a name');
  const c = raw.compare;
  if (!isRecord(c)) throw new ManifestError('compare is not an object');
  onlyKeys(c, ['mode', 'abs_tol', 'rel_tol'], 'compare');
  if (!(COMPARE_MODES as readonly unknown[]).includes(c.mode)) throw new ManifestError(`compare.mode is ${JSON.stringify(c.mode)}, not one of ${COMPARE_MODES.join(', ')}`);
  const compare: Compare = { mode: c.mode as CompareMode };
  for (const k of ['abs_tol', 'rel_tol'] as const) {
    const v = c[k];
    if (v === undefined) continue;
    if (c.mode !== 'float') throw new ManifestError(`compare.${k} is a float comparison's tolerance: compare mode ${String(c.mode)} takes none`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new ManifestError(`compare.${k} is not a finite number at least 0`);
    compare[k] = v;
  }
  if (!Array.isArray(raw.runtimes) || raw.runtimes.length === 0 || raw.runtimes.some((r) => !(RUNTIMES as readonly unknown[]).includes(r))) {
    throw new ManifestError(`runtimes is not a list of ${RUNTIMES.join(' and ')}`);
  }
  if (!Array.isArray(raw.cases)) throw new ManifestError('cases is not a list');
  const seen = new Set<string>();
  const cases: Case[] = raw.cases.map((x, i) => {
    if (!isRecord(x)) throw new ManifestError(`cases[${i}] is not an object`);
    onlyKeys(x, ['id', 'points', 'time_cap_ms'], `cases[${i}]`);
    if (typeof x.id !== 'string' || !CASE_ID_RE.test(x.id)) throw new ManifestError(`cases[${i}].id is not a case id (1 to 64 letters, digits, _ and -, starting with a letter or a digit)`);
    // A case-insensitive disk holds A.out and a.out as one file.
    const key = x.id.toLowerCase();
    if (seen.has(key)) throw new ManifestError(`cases[${i}].id ${x.id} is another case's id (letter case ignored)`);
    seen.add(key);
    if (!isInt(x.points) || x.points < 0 || x.points > MAX_POINTS) throw new ManifestError(`cases[${i}].points is not a whole number from 0 to ${MAX_POINTS}`);
    if (!isInt(x.time_cap_ms) || x.time_cap_ms < 1) throw new ManifestError(`cases[${i}].time_cap_ms is not a whole number of milliseconds`);
    return { id: x.id, points: x.points, time_cap_ms: x.time_cap_ms };
  });
  return { format: REFERENCE_FORMAT, phase: raw.phase as ReferenceManifest['phase'], objective: raw.objective, compare, runtimes: raw.runtimes as string[], cases };
}

// ---------------------------------------------------------------- comparing

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const LF = 10;
const CR = 13;
/** The whitespace a line's end sheds (tab, vertical tab, form feed, space): packs.ts linesOf's [\t\v\f ]. */
const isLineSpace = (c: number): boolean => c === 9 || c === 11 || c === 12 || c === 32;
/** The whitespace tokens are split on: packs.ts's [\t\n\v\f\r ]. */
const isTokenSpace = (c: number): boolean => c === 9 || c === 10 || c === 11 || c === 12 || c === 13 || c === 32;

/** UTF-8 text with a leading BOM dropped, or null when the bytes are not UTF-8. */
export function textOf(bytes: Uint8Array): string | null {
  let s: string;
  try {
    s = UTF8.decode(bytes);
  } catch {
    return null;
  }
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * The lines of `s` as packs.ts linesOf reads them, as [start, end) ranges of `s`, one at a time: CRLF and a
 * lone CR are line breaks as LF is, each line's trailing whitespace is left out of its range, and the
 * trailing lines that are empty once trimmed are not yielded. Those are exactly the lines after the last
 * character that is neither a line break nor such whitespace, so the walk stops there.
 */
export function* lineRanges(s: string): Generator<[number, number]> {
  let end = s.length;
  while (end > 0) {
    const c = s.charCodeAt(end - 1);
    if (c === LF || c === CR || isLineSpace(c)) end -= 1;
    else break;
  }
  if (end === 0) return;
  let i = 0;
  for (;;) {
    let j = i;
    while (j < end) {
      const c = s.charCodeAt(j);
      if (c === LF || c === CR) break;
      j += 1;
    }
    let k = j;
    while (k > i && isLineSpace(s.charCodeAt(k - 1))) k -= 1;
    yield [i, k];
    if (j >= end) return;
    i = s.charCodeAt(j) === CR && s.charCodeAt(j + 1) === LF ? j + 2 : j + 1;
  }
}

/** The whitespace-separated tokens of `s` as packs.ts tokensOf splits them, as [start, end) ranges, one at a time. */
export function* tokenRanges(s: string): Generator<[number, number]> {
  const n = s.length;
  let i = 0;
  for (;;) {
    while (i < n && isTokenSpace(s.charCodeAt(i))) i += 1;
    if (i >= n) return;
    let j = i;
    while (j < n && !isTokenSpace(s.charCodeAt(j))) j += 1;
    yield [i, j];
    i = j;
  }
}

/** How many tokens tokenRanges yields, counted without a range made for each. */
export function tokenCount(s: string): number {
  let count = 0;
  let inToken = false;
  for (let i = 0; i < s.length; i++) {
    const space = isTokenSpace(s.charCodeAt(i));
    if (!space && !inToken) count += 1;
    inToken = !space;
  }
  return count;
}

/** What is left of an iterator, counted. */
function rest(it: Iterator<unknown>): number {
  let n = 0;
  while (!it.next().done) n += 1;
  return n;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

/**
 * Compare an output with its reference in a mode other than checker (the header's rules: packs.ts
 * comparePackOutput's, verdict for verdict). `actual` null: the entry wrote no output. Never throws on any
 * bytes; compare mode checker is a RangeError (main.ts runs the checker).
 */
export function compareOutput(compare: Compare, expected: Uint8Array, actual: Uint8Array | null): Verdict {
  if (actual === null) return { pass: false, why: 'no output' };
  if (compare.mode === 'checker') throw new RangeError('compare mode checker runs the checker: compareOutput takes the other modes');
  if (compare.mode === 'exact') {
    if (sameBytes(actual, expected)) return { pass: true, why: null };
    return { pass: false, why: `the output differs from the reference (${actual.byteLength} bytes against ${expected.byteLength})` };
  }
  const want = textOf(expected);
  if (want === null) return { pass: false, why: 'the reference is not valid UTF-8, which a text comparison needs' };
  const got = textOf(actual);
  if (got === null) return { pass: false, why: 'the output is not valid UTF-8' };
  if (compare.mode === 'lines') {
    const a = lineRanges(got);
    const e = lineRanges(want);
    let i = 0;
    for (;;) {
      const x = a.next();
      const y = e.next();
      if (x.done === true || y.done === true) {
        if (x.done === true && y.done === true) return { pass: true, why: null };
        const got1 = i + (x.done === true ? 0 : 1 + rest(a));
        const want1 = i + (y.done === true ? 0 : 1 + rest(e));
        return { pass: false, why: `${got1} lines, ${want1} expected` };
      }
      const [a0, a1] = x.value;
      const [e0, e1] = y.value;
      if (a1 - a0 !== e1 - e0 || got.slice(a0, a1) !== want.slice(e0, e1)) return { pass: false, why: `line ${i + 1} differs` };
      i += 1;
    }
  }
  const na = tokenCount(got);
  const ne = tokenCount(want);
  if (na !== ne) return { pass: false, why: `${na} tokens, ${ne} expected` };
  const a = tokenRanges(got);
  const e = tokenRanges(want);
  for (let i = 0; i < ne; i++) {
    const [a0, a1] = a.next().value as [number, number];
    const [e0, e1] = e.next().value as [number, number];
    const want1 = want.slice(e0, e1);
    const got1 = got.slice(a0, a1);
    if (compare.mode === 'float' && NUMBER_RE.test(want1)) {
      const x = Number(want1);
      const y = NUMBER_RE.test(got1) ? Number(got1) : Number.NaN;
      if (!Number.isFinite(y)) return { pass: false, why: `token ${i + 1} is not a finite number` };
      if (!Number.isFinite(x)) return { pass: false, why: `the reference's token ${i + 1} overflows a double` };
      const diff = Math.abs(y - x);
      if (diff <= (compare.abs_tol ?? 0) || diff <= (compare.rel_tol ?? 0) * Math.abs(x)) continue;
      return { pass: false, why: `token ${i + 1} is off by ${diff}, outside the tolerance` };
    }
    if (got1 !== want1) return { pass: false, why: `token ${i + 1} differs` };
  }
  return { pass: true, why: null };
}

/** How a checker run ended, as node's spawnSync reports it. */
export interface CheckerRun {
  status: number | null;
  signal: string | null;
  /** The spawn's error (its code ETIMEDOUT past the timeout, ENOBUFS past the stderr cap), or null. */
  error: { code?: string; message: string } | null;
}

/** A checker's verdict from its exit, as the pack build's checker driver reads it: 0 accepts, 1 rejects, anything else (or past the timeout) is the checker's fault and fails the case. */
export function checkerVerdict(r: CheckerRun): Verdict {
  if (r.status === 0) return { pass: true, why: null };
  if (r.status === 1) return { pass: false, why: 'the checker rejects it' };
  if (r.error?.code === 'ETIMEDOUT') return { pass: false, why: `checker fault: it ran past ${CHECKER_TIMEOUT_MS} ms` };
  return { pass: false, why: `checker fault: ${r.error !== null ? r.error.message : r.signal !== null ? `signal ${r.signal}` : `exit ${r.status}`}` };
}

// ---------------------------------------------------------------- what the scorer writes

/** One case judged. */
export interface Judged {
  case: Case;
  verdict: Verdict;
}

/** scores.json: the scored columns every code-tests leaderboard carries. */
export interface Scores {
  passed: 0 | 1;
  score: number;
  tests_passed: number;
  tests_total: number;
}

/** The scores of a phase's judged cases (the header). */
export function scoresOf(judged: readonly Judged[]): Scores {
  const passing = judged.filter((j) => j.verdict.pass);
  return {
    passed: judged.length > 0 && passing.length === judged.length ? 1 : 0,
    score: passing.reduce((s, j) => s + j.case.points, 0),
    tests_passed: passing.length,
    tests_total: judged.length,
  };
}

/** One row of checks.json (grader/program-scores.ts ScorerCheck). */
export interface CheckRow {
  key: string;
  title: string;
  points: number;
  earned: number;
  pass: boolean;
  detail?: string;
}

/** checks.json's rows: one per case in the manifest's order, or null for a phase with no case (no file). */
export function checksOf(judged: readonly Judged[]): CheckRow[] | null {
  if (judged.length === 0) return null;
  return judged.map((j) => ({
    key: j.case.id,
    title: `case ${j.case.id}`,
    points: j.case.points,
    earned: j.verdict.pass ? j.case.points : 0,
    pass: j.verdict.pass,
    ...(j.verdict.pass || j.verdict.why === null ? {} : { detail: j.verdict.why }),
  }));
}
