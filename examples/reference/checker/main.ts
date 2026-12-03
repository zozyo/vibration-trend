// The Vibration pack's checker (node22), run as the scorer runs it:
//   node /reference/checker/main.ts <input> <expected> <output>
// Exit 0 accepts the output, 1 rejects it, 2 is the checker's own fault (an unreadable input or reference).
//
// The brief's scoring: the output is valid (a UTF-8 JSON object holding label and onset_time, each once and nothing
// else; label one of the five; onset_time a finite number for a change, null otherwise; for a change within the
// inclusive input time range) and its label is the reference's; for a change, onset_time is also within 4 days of
// the closed interval between the adjacent readings bracketing the reference onset (one time when the onset is a
// reading). Every case's onset has active readings on both sides with no glitch or floor reading near it, so the
// raw adjacent readings are the brief's adjacent active readings. Words on stderr never quote the reference.
//
// Written in plain JavaScript syntax (valid TypeScript) with no import statement, so it runs the same whether node
// takes the file as CommonJS or as an ES module.
const fs = process.getBuiltinModule('node:fs');

const LABELS = ['sustained_rise', 'step_stable', 'spike_recovery', 'no_change', 'insufficient_data'];
const CHANGES = new Set(['sustained_rise', 'step_stable', 'spike_recovery']);
const TOL_DAYS = 4;
const EPS = 1e-9; // float slack on the bracket's edges only

class Reject extends Error {}

// A strict JSON parser (RFC 8259): the same values JSON.parse gives, but a key repeated in an object is an error
// (JSON.parse keeps the last one silently), and so is anything after the value but whitespace.
function parseStrict(text) {
  let i = 0;
  const n = text.length;
  const bad = (why) => {
    throw new Reject(`not valid JSON (${why} at character ${i})`);
  };
  const ws = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const value = (depth) => {
    if (depth > 64) bad('nesting too deep');
    ws();
    if (i >= n) bad('unexpected end');
    const c = text[i];
    if (c === '{') return object(depth);
    if (c === '[') return array(depth);
    if (c === '"') return string();
    if (c === 't') return literal('true', true);
    if (c === 'f') return literal('false', false);
    if (c === 'n') return literal('null', null);
    return number();
  };
  const literal = (word, v) => {
    if (text.startsWith(word, i)) {
      i += word.length;
      return v;
    }
    return bad('unexpected token');
  };
  const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const number = () => {
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m === null || m[0] === '') bad('unexpected token');
    i += m[0].length;
    return Number(m[0]);
  };
  const string = () => {
    i++; // the opening quote
    let out = '';
    for (;;) {
      if (i >= n) bad('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return out;
      }
      if (c < 0x20) bad('a control character in a string');
      if (c === 0x5c) {
        const e = text[i + 1];
        const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e !== undefined && Object.prototype.hasOwnProperty.call(simple, e)) {
          out += simple[e];
          i += 2;
        } else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
        } else bad('a bad escape');
      } else {
        out += text[i];
        i++;
      }
    }
  };
  const array = (depth) => {
    i++;
    const out = [];
    ws();
    if (text[i] === ']') {
      i++;
      return out;
    }
    for (;;) {
      out.push(value(depth + 1));
      ws();
      if (text[i] === ',') i++;
      else if (text[i] === ']') {
        i++;
        return out;
      } else bad('expected , or ]');
    }
  };
  const object = (depth) => {
    i++;
    const out = Object.create(null);
    const seen = new Set();
    ws();
    if (text[i] === '}') {
      i++;
      return out;
    }
    for (;;) {
      ws();
      if (text[i] !== '"') bad('expected a key');
      const k = string();
      if (seen.has(k)) throw new Reject(`the key ${JSON.stringify(k).slice(0, 40)} appears twice`);
      seen.add(k);
      ws();
      if (text[i] !== ':') bad('expected :');
      i++;
      out[k] = value(depth + 1);
      ws();
      if (text[i] === ',') i++;
      else if (text[i] === '}') {
        i++;
        return out;
      } else bad('expected , or }');
    }
  };
  const v = value(0);
  ws();
  if (i !== n) bad('more after the value');
  return v;
}

/** An answer's {label, onset_time} from its bytes, or Reject saying why it is not a valid answer. */
function answerOf(bytes, what) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Reject(`${what} is not UTF-8`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const v = parseStrict(text);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Reject(`${what} is not a JSON object`);
  const keys = Object.keys(v);
  if (keys.length !== 2 || !keys.includes('label') || !keys.includes('onset_time')) throw new Reject(`${what} does not hold exactly the keys label and onset_time`);
  if (typeof v.label !== 'string' || !LABELS.includes(v.label)) throw new Reject(`${what}'s label is not one of the five labels`);
  if (CHANGES.has(v.label)) {
    if (typeof v.onset_time !== 'number' || !Number.isFinite(v.onset_time)) throw new Reject(`${what} names a change, and its onset_time is not a finite number`);
  } else if (v.onset_time !== null) throw new Reject(`${what} names no change, and its onset_time is not null`);
  return { label: v.label, onset: v.onset_time };
}

/** The verdict on one output: null when it passes, else why not (never quoting the reference). */
function judge(timestamps, expected, outputBytes) {
  let got;
  try {
    got = answerOf(outputBytes, 'the output');
  } catch (err) {
    if (err instanceof Reject) return err.message;
    throw err;
  }
  const t = timestamps;
  if (got.onset !== null && (got.onset < t[0] || got.onset > t[t.length - 1])) return 'onset_time is outside the input time range';
  if (got.label !== expected.label) return 'the label is wrong';
  if (expected.onset === null) return null;
  // the bracket: the adjacent readings around the reference onset, or the onset itself when it is a reading
  const want = expected.onset;
  let lo = t[0];
  let hi = t[t.length - 1];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === want) {
      lo = want;
      hi = want;
      break;
    }
    if (t[i] < want) lo = t[i];
    else {
      hi = t[i];
      break;
    }
  }
  if (got.onset < lo - TOL_DAYS - EPS || got.onset > hi + TOL_DAYS + EPS) return `onset_time is more than ${TOL_DAYS} days from the readings bracketing the onset`;
  return null;
}

function main(argv) {
  if (argv.length !== 3) {
    process.stderr.write('usage: node main.ts <input> <expected> <output>\n');
    return 2;
  }
  const [inputPath, expectedPath, outputPath] = argv;
  let timestamps;
  let expected;
  try {
    const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    timestamps = input.timestamps;
    if (!Array.isArray(timestamps) || timestamps.length === 0 || !timestamps.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('no timestamps');
    expected = answerOf(fs.readFileSync(expectedPath), 'the reference');
    if (expected.onset !== null && (expected.onset < timestamps[0] || expected.onset > timestamps[timestamps.length - 1])) throw new Error('the reference onset is outside the input');
  } catch (err) {
    process.stderr.write(`checker fault: the case's input or reference cannot be read (${err instanceof Error ? err.constructor.name : 'error'})\n`);
    return 2;
  }
  let output;
  try {
    output = fs.readFileSync(outputPath);
  } catch {
    process.stderr.write('no output\n');
    return 1;
  }
  const why = judge(timestamps, expected, output);
  if (why !== null) {
    process.stderr.write(`${why}\n`);
    return 1;
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
