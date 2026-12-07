'use strict';
/**
 * PHP-faithful helpers (shared file - merge-append only).
 * mt_rand family is bit-exact with PHP >= 7.1 (MT19937, range scaling via php_mt_rand_range32).
 */
const nodeCrypto = require('crypto');

// ---------------------------------------------------------------- Mersenne Twister (PHP 7.1+)
const MT_N = 624;
const MT_M = 397;
const _mt = { state: new Uint32Array(MT_N), next: 0, left: 0, seeded: false };

function _mtInit(seed) {
  const s = _mt.state;
  s[0] = seed >>> 0;
  for (let i = 1; i < MT_N; i++) {
    const prev = (s[i - 1] ^ (s[i - 1] >>> 30)) >>> 0;
    s[i] = (Math.imul(1812433253, prev) + i) >>> 0;
  }
}

function _twist(m, u, v) {
  const mix = ((u & 0x80000000) | (v & 0x7fffffff)) >>> 0;
  return (m ^ (mix >>> 1) ^ ((v & 1) ? 0x9908b0df : 0)) >>> 0;
}

function _mtReload() {
  const s = _mt.state;
  let p = 0;
  for (let i = MT_N - MT_M; i--; ++p) s[p] = _twist(s[p + MT_M], s[p], s[p + 1]);
  for (let i = MT_M; --i; ++p) s[p] = _twist(s[p + MT_M - MT_N], s[p], s[p + 1]);
  s[p] = _twist(s[p + MT_M - MT_N], s[p], s[0]);
  _mt.left = MT_N;
  _mt.next = 0;
}

function mt_srand(seed) {
  if (seed === undefined || seed === null) seed = nodeCrypto.randomInt(0, 0x100000000);
  _mtInit(Number(seed) >>> 0);
  _mtReload();
  _mt.seeded = true;
}

/** raw 32-bit output (php_mt_rand) */
function _mtRand32() {
  if (!_mt.seeded) mt_srand();
  if (_mt.left === 0) _mtReload();
  --_mt.left;
  let s1 = _mt.state[_mt.next++];
  s1 = (s1 ^ (s1 >>> 11)) >>> 0;
  s1 = (s1 ^ ((s1 << 7) & 0x9d2c5680)) >>> 0;
  s1 = (s1 ^ ((s1 << 15) & 0xefc60000)) >>> 0;
  return (s1 ^ (s1 >>> 18)) >>> 0;
}

function _range32(umax) {
  let result = _mtRand32();
  if (umax === 0xffffffff) return result;
  umax += 1;
  if (umax <= 0x80000000 && (umax & (umax - 1)) === 0) return (result & (umax - 1)) >>> 0;
  const limit = 0xffffffff - (0xffffffff % umax) - 1;
  while (result > limit) result = _mtRand32();
  return result % umax;
}

function _range64(umax) {
  const rnd = () => (BigInt(_mtRand32()) << 32n) | BigInt(_mtRand32());
  let result = rnd();
  const MAX = 0xffffffffffffffffn;
  if (umax === MAX) return result;
  umax += 1n;
  if ((umax & (umax - 1n)) === 0n) return result & (umax - 1n);
  const limit = MAX - (MAX % umax) - 1n;
  while (result > limit) result = rnd();
  return result % umax;
}

function mt_getrandmax() { return 2147483647; }

function mt_rand(min, max) {
  if (min === undefined) return _mtRand32() >>> 1;
  min = Math.trunc(Number(min));
  max = Math.trunc(Number(max));
  if (max < min) throw new RangeError('mt_rand(): Argument #2 ($max) must be greater than or equal to argument #1 ($min)');
  const umax = max - min;
  if (umax > 0xffffffff) return Number(BigInt(min) + _range64(BigInt(umax)));
  return min + _range32(umax);
}

/** rand(): alias of mt_rand with legacy swap of reversed bounds */
function rand(min, max) {
  if (min === undefined) return _mtRand32() >>> 1;
  min = Math.trunc(Number(min));
  max = Math.trunc(Number(max));
  if (max < min) return mt_rand(max, min);
  return mt_rand(min, max);
}

// ---------------------------------------------------------------- crc32 / md5
let _crcTable = null;
function crc32(str) {
  if (!_crcTable) {
    _crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[n] = c >>> 0;
    }
  }
  const buf = Buffer.isBuffer(str) ? str : Buffer.from(String(str), 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = _crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function md5(str) {
  return nodeCrypto.createHash('md5').update(Buffer.isBuffer(str) ? str : Buffer.from(String(str), 'utf8')).digest('hex');
}

// ---------------------------------------------------------------- round / number_format (PHP 8.2 semantics)
function _roundHelper(v) { return v >= 0 ? Math.floor(v + 0.5) : Math.ceil(v - 0.5); }
function _intpow10(p) { return Math.pow(10, p); }

function round(value, places = 0) {
  value = Number(value);
  places = Math.trunc(Number(places) || 0);
  if (!Number.isFinite(value) || value === 0) return value;
  const precisionPlaces = 14 - Math.floor(Math.log10(Math.abs(value)));
  const f1 = _intpow10(Math.abs(places));
  let tmp;
  if (precisionPlaces > places && precisionPlaces - 15 < places) {
    let usePrecision = precisionPlaces < -(4 * 15) ? -(4 * 15) : precisionPlaces;
    const f2 = _intpow10(Math.abs(usePrecision));
    tmp = usePrecision >= 0 ? value * f2 : value / f2;
    tmp = _roundHelper(tmp);
    usePrecision = places - usePrecision;
    usePrecision = Math.max(-4 * 15, usePrecision);
    tmp = tmp / _intpow10(Math.abs(usePrecision));
  } else {
    tmp = places >= 0 ? value * f1 : value / f1;
    if (Math.abs(tmp) >= 1e15) return value;
  }
  tmp = _roundHelper(tmp);
  if (Math.abs(places) < 23) {
    tmp = places > 0 ? tmp / f1 : tmp * f1;
  } else {
    tmp = Number(tmp.toFixed(15) + 'e' + (-places));
  }
  return tmp;
}

function number_format(num, decimals = 0, decPoint = '.', thousandsSep = ',') {
  num = Number(num);
  decimals = Math.max(0, Math.trunc(Number(decimals) || 0));
  let d = round(num, decimals);
  const neg = d < 0;
  d = Math.abs(d);
  const s = d.toFixed(decimals);
  const parts = s.split('.');
  let ip = parts[0];
  const fp = parts[1];
  if (thousandsSep !== '') ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
  let out = ip;
  if (decimals > 0) out += decPoint + (fp || '');
  if (neg && /[1-9]/.test(s)) out = '-' + out;
  return out;
}

// ---------------------------------------------------------------- strings
function ucfirst(s) {
  s = String(s);
  return s.length ? s.charAt(0).replace(/[a-z]/, (c) => c.toUpperCase()) + s.slice(1) : s;
}
function ucwords(s, delimiters = ' \t\r\n\f\v') {
  s = String(s);
  let out = '';
  let up = true;
  for (const ch of s) {
    out += up ? ch.replace(/[a-z]/, (c) => c.toUpperCase()) : ch;
    up = delimiters.includes(ch);
  }
  return out;
}
const STR_PAD_LEFT = 0;
const STR_PAD_RIGHT = 1;
const STR_PAD_BOTH = 2;
function str_pad(input, length, padStr = ' ', type = STR_PAD_RIGHT) {
  input = String(input);
  const need = length - input.length;
  if (need <= 0 || padStr === '') return input;
  const mk = (n) => padStr.repeat(Math.ceil(n / padStr.length)).slice(0, n);
  if (type === STR_PAD_LEFT || type === 'left') return mk(need) + input;
  if (type === STR_PAD_BOTH || type === 'both') { const l = Math.floor(need / 2); return mk(l) + input + mk(need - l); }
  return input + mk(need);
}

function mb_substr(s, start, length = null) {
  const a = Array.from(String(s));
  if (start < 0) start = Math.max(0, a.length + start);
  if (length === null || length === undefined) return a.slice(start).join('');
  if (length < 0) return a.slice(start, a.length + length).join('');
  return a.slice(start, start + length).join('');
}
function mb_strtolower(s) { return String(s).toLowerCase(); }
function strtolower(s) { return String(s).replace(/[A-Z]/g, (c) => c.toLowerCase()); }
function strtoupper(s) { return String(s).replace(/[a-z]/g, (c) => c.toUpperCase()); }
/** PHP trim default charset: " \t\n\r\0\x0B" */
function trim(s, chars = ' \t\n\r\0\x0B') {
  s = String(s);
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}
/** strtr with an array of replacements (longest key first) */
function strtr(str, map) {
  str = String(str);
  const keys = Object.keys(map).filter((k) => k !== '').sort((x, y) => y.length - x.length);
  let out = '';
  let i = 0;
  outer: while (i < str.length) {
    for (const k of keys) {
      if (str.startsWith(k, i)) { out += map[k]; i += k.length; continue outer; }
    }
    out += str[i++];
  }
  return out;
}
function explode(delim, s, limit) {
  const parts = String(s).split(delim);
  if (limit === undefined || limit === null) return parts;
  if (limit > 0 && parts.length > limit) return parts.slice(0, limit - 1).concat(parts.slice(limit - 1).join(delim));
  if (limit < 0) return parts.slice(0, limit);
  return parts;
}
function implode(glue, arr) { return arr.join(glue); }
/** (int) cast of a scalar */
function intval(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === undefined) return 0;
  const m = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(String(v));
  return m ? Math.trunc(Number(m[0])) : 0;
}
function floatval(v) {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined || typeof v === 'boolean') return v ? 1 : 0;
  const m = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(String(v));
  return m ? Number(m[0]) : 0;
}
function isNumeric(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  return /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(v);
}
/** PHP empty() */
function empty(v) {
  if (v === undefined || v === null || v === false || v === 0 || v === '' || v === '0') return true;
  if (Array.isArray(v)) return v.length === 0;
  return false;
}
function deg2rad(d) { return d / 180 * Math.PI; }

// ---------------------------------------------------------------- arrays
function array_pad(arr, size, value) {
  const a = arr.slice();
  if (Math.abs(size) <= a.length) return a;
  const pad = new Array(Math.abs(size) - a.length).fill(value);
  return size > 0 ? a.concat(pad) : pad.concat(a);
}
function array_sum(arr) { return Object.values(arr).reduce((a, b) => a + Number(b), 0); }
function array_slice(arr, offset, length) {
  if (length === undefined || length === null) return arr.slice(offset);
  return length < 0 ? arr.slice(offset, length) : arr.slice(offset, offset + length);
}

module.exports = Object.assign(module.exports, {
  mt_srand, mt_rand, rand, mt_getrandmax, crc32, md5, round, number_format,
  ucfirst, ucwords, str_pad, STR_PAD_LEFT, STR_PAD_RIGHT, STR_PAD_BOTH, mb_substr, mb_strtolower, strtolower, strtoupper,
  trim, strtr, explode, implode, intval, floatval, isNumeric, empty, deg2rad, array_pad, array_sum, array_slice,
});

// ---------------------------------------------------------------- json_encode (PHP flags) / Blade @json
const JSON_HEX_TAG = 1, JSON_HEX_AMP = 2, JSON_HEX_APOS = 4, JSON_HEX_QUOT = 8, JSON_UNESCAPED_SLASHES = 64, JSON_UNESCAPED_UNICODE = 256;
function _jsonStr(s, flags) {
  let out = '"';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += (flags & JSON_HEX_QUOT) ? '\\u0022' : '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '/') out += (flags & JSON_UNESCAPED_SLASHES) ? '/' : '\\/';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '<' && (flags & JSON_HEX_TAG)) out += '\\u003C';
    else if (ch === '>' && (flags & JSON_HEX_TAG)) out += '\\u003E';
    else if (ch === '&' && (flags & JSON_HEX_AMP)) out += '\\u0026';
    else if (ch === "'" && (flags & JSON_HEX_APOS)) out += '\\u0027';
    else if (c < 0x20) out += '\\u' + c.toString(16).padStart(4, '0');
    else if (c > 0x7f && !(flags & JSON_UNESCAPED_UNICODE)) {
      if (c > 0xffff) { const v = c - 0x10000; out += '\\u' + (0xd800 + (v >> 10)).toString(16) + '\\u' + (0xdc00 + (v & 0x3ff)).toString(16); }
      else out += '\\u' + c.toString(16).padStart(4, '0');
    } else out += ch;
  }
  return out + '"';
}
function json_encode(v, flags = 0) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return _jsonStr(v, flags);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '0';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v.toJSON === 'function') return json_encode(v.toJSON(), flags);
  if (Array.isArray(v)) return '[' + v.map((x) => json_encode(x, flags)).join(',') + ']';
  if (v instanceof Map) return '{' + [...v].map(([k, x]) => _jsonStr(k, flags) + ':' + json_encode(x, flags)).join(',') + '}';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).map((k) => _jsonStr(k, flags) + ':' + json_encode(v[k], flags)).join(',') + '}';
}
/** Blade `@json($x)` == json_encode($x, JSON_HEX_TAG|JSON_HEX_APOS|JSON_HEX_AMP|JSON_HEX_QUOT) */
function blade_json(v) { return json_encode(v, 15); }

module.exports = Object.assign(module.exports, {
  json_encode, blade_json, JSON_HEX_TAG, JSON_HEX_AMP, JSON_HEX_APOS, JSON_HEX_QUOT, JSON_UNESCAPED_SLASHES, JSON_UNESCAPED_UNICODE,
});
