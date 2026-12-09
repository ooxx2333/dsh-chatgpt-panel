// TEST ONLY — T7.1-A isolated prototype. Not production code.
// RFC 8785 (JCS) canonicalization + strict JSON parsing (duplicate-key rejection).
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function canonString(value, path) {
  if (typeof value !== 'string') throw new Error(`E_TYPE ${path}`);
  if (LONE.test(value)) throw new Error(`E_STRING_LONE_SURROGATE ${path}`);
  return JSON.stringify(value);
}

export function canonicalize(value, path = '$') {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new Error(`E_NUMBER_NONFINITE ${path}`);
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (t === 'string') return canonString(value, path);
  if (Array.isArray(value)) {
    return `[${value.map((item, i) => canonicalize(item, `${path}[${i}]`)).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      canonString(key, path);
      parts.push(`${canonString(key, path)}:${canonicalize(value[key], `${path}.${key}`)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`E_TYPE ${path}`);
}

// Strict parser: rejects duplicate keys, trailing data and malformed numbers.
export function strictParse(text) {
  if (typeof text !== 'string') throw new Error('E_JSON_NOT_STRING');
  let i = 0;
  const n = text.length;
  const skip = () => { while (i < n && ' \t\n\r'.includes(text[i])) i++; };
  const fail = (msg) => { throw new Error(`E_JSON ${msg} at ${i}`); };

  function parseString() {
    const start = i;
    i++; // opening quote
    while (i < n) {
      const c = text[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { i++; return JSON.parse(text.slice(start, i)); }
      i++;
    }
    fail('unterminated string');
  }
  function parseNumber() {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) fail('invalid value');
    i += m[0].length;
    return Number(m[0]);
  }
  function parseObject() {
    i++; // {
    const out = {};
    const seen = new Set();
    skip();
    if (text[i] === '}') { i++; return out; }
    for (;;) {
      skip();
      if (text[i] !== '"') fail('expected key');
      const key = parseString();
      if (seen.has(key)) throw new Error(`E_JSON_DUPLICATE_KEY ${key}`);
      seen.add(key);
      skip();
      if (text[i] !== ':') fail('expected colon');
      i++;
      out[key] = parseValue();
      skip();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return out; }
      fail('expected , or }');
    }
  }
  function parseArray() {
    i++;
    const out = [];
    skip();
    if (text[i] === ']') { i++; return out; }
    for (;;) {
      out.push(parseValue());
      skip();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return out; }
      fail('expected , or ]');
    }
  }
  function parseValue() {
    skip();
    const c = text[i];
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === '"') return parseString();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    return parseNumber();
  }

  const value = parseValue();
  skip();
  if (i !== n) fail('trailing data');
  return value;
}
