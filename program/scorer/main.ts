// The house tests scorer (program/v1, node22): every code bounty graded on a test pack is scored by this
// directory (a pack harness's scorer_sha256 seals it; grader/worker.ts and the kit read it from
// competitions/code-tests-01/scorer/ and re-hash it before use). It runs after the entry, in a container
// of its own: the entry's outputs read-only at /output (one <id>.out per case it answered), the phase's
// reference tree read-only at /reference (manifest.json, each case's <id>.out, and in compare mode checker
// each case's <id>.in and the sealed checker under checker/), and /scores writable.
//
// For each case of /reference/manifest.json, in its order: the output is /output/<id>.out when that is a
// regular file (anything else, or nothing, is no output, which fails the case), judged by judge.ts
// compareOutput against /reference/<id>.out, or in compare mode checker by the checker: node
// /reference/checker/main.ts <input> <expected> <output> (paths), at most CHECKER_TIMEOUT_MS and
// CHECKER_MAX_STDERR bytes of stderr, run here in the scorer's container, 0 accepting and 1 rejecting
// (judge.ts checkerVerdict: anything else is the checker's fault and fails the case). Then
// /scores/scores.json {score, passed, tests_passed, tests_total} and /scores/checks.json (judge.ts
// scoresOf, checksOf). A manifest that does not read, or a reference file that is not there, is the
// pack's fault: the scorer exits 1 and the grade is a scorer fault, never the entry's.
//
// Outside a container (the process sandbox, the tests) MAKEFUN_OUTPUT_DIR, MAKEFUN_REFERENCE_DIR and
// MAKEFUN_SCORES_DIR stand in for the mounts.

import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKER_MAX_STDERR, CHECKER_TIMEOUT_MS, checkerVerdict, checksOf, compareOutput, parseManifest, scoresOf, type Judged, type Verdict } from './judge.ts';

const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const REFERENCE_DIR = process.env.MAKEFUN_REFERENCE_DIR ?? '/reference';
const SCORES_DIR = process.env.MAKEFUN_SCORES_DIR ?? '/scores';

/** /output/<id>.out when it is a regular file (never through a link), else null: no output. */
function outputPath(id: string): string | null {
  const file = join(OUTPUT_DIR, `${id}.out`);
  try {
    return lstatSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/** A reference file's bytes; missing or not a regular file is the pack's fault (thrown: exit 1). */
function referenceBytes(name: string): Buffer {
  const file = join(REFERENCE_DIR, name);
  if (!lstatSync(file).isFile()) throw new Error(`the reference ${name} is not a regular file`);
  return readFileSync(file);
}

const manifest = parseManifest(referenceBytes('manifest.json').toString('utf8'));
const checker = join(REFERENCE_DIR, 'checker', 'main.ts');
if (manifest.compare.mode === 'checker' && !lstatSync(checker).isFile()) throw new Error('compare mode checker: the reference holds no checker/main.ts');

const judged: Judged[] = manifest.cases.map((c) => {
  const out = outputPath(c.id);
  let verdict: Verdict;
  if (manifest.compare.mode === 'checker') {
    const input = join(REFERENCE_DIR, `${c.id}.in`);
    const expected = join(REFERENCE_DIR, `${c.id}.out`);
    for (const f of [input, expected]) if (!lstatSync(f).isFile()) throw new Error(`the reference ${f} is not a regular file`);
    if (out === null) verdict = { pass: false, why: 'no output' };
    else {
      const r = spawnSync(process.execPath, [checker, input, expected, out], { stdio: ['ignore', 'ignore', 'pipe'], timeout: CHECKER_TIMEOUT_MS, maxBuffer: CHECKER_MAX_STDERR, killSignal: 'SIGKILL' });
      const error = r.error === undefined ? null : { code: (r.error as NodeJS.ErrnoException).code, message: r.error.message };
      verdict = checkerVerdict({ status: r.status, signal: r.signal, error });
    }
  } else {
    const expected = referenceBytes(`${c.id}.out`);
    verdict = compareOutput(manifest.compare, expected, out === null ? null : readFileSync(out));
  }
  return { case: c, verdict };
});

mkdirSync(SCORES_DIR, { recursive: true });
writeFileSync(join(SCORES_DIR, 'scores.json'), `${JSON.stringify(scoresOf(judged))}\n`);
const checks = checksOf(judged);
if (checks !== null) writeFileSync(join(SCORES_DIR, 'checks.json'), `${JSON.stringify(checks)}\n`);
