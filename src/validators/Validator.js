'use strict';
/**
 * Laravel-compatible validation engine (subset used by the portal): required, nullable, string, array, boolean,
 * integer, email, min, max, confirmed - with Laravel 12's English messages, wildcard attributes (`f.*`) and
 * custom messages keyed `attr.rule` / `f.*.max`. Used by src/validators/*Request.js and `req.validate()`.
 */
class ValidationError extends Error {
  /** @param errors {attr: [messages]} */
  constructor(errors) {
    errors = Object.fromEntries(Object.entries(errors || {}).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]));
    const flat = Object.values(errors).flat();
    let message = flat[0] || 'The given data was invalid.';
    if (flat.length > 1) message += ` (and ${flat.length - 1} more error${flat.length - 1 === 1 ? '' : 's'})`;
    super(message);
    this.name = 'ValidationError';
    this.status = 422;
    this.statusCode = 422;
    this.errors = errors;
  }
}

const MSG = {
  required: 'The :attribute field is required.',
  string: 'The :attribute field must be a string.',
  array: 'The :attribute field must be an array.',
  boolean: 'The :attribute field must be true or false.',
  integer: 'The :attribute field must be an integer.',
  email: 'The :attribute field must be a valid email address.',
  confirmed: 'The :attribute field confirmation does not match.',
  min: { numeric: 'The :attribute field must be at least :min.', string: 'The :attribute field must be at least :min characters.', array: 'The :attribute field must have at least :min items.' },
  max: { numeric: 'The :attribute field must not be greater than :max.', string: 'The :attribute field must not be greater than :max characters.', array: 'The :attribute field must not have more than :max items.' },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strlen = (s) => Array.from(String(s)).length;

function has(data, path) {
  let cur = data;
  for (const p of path) {
    if (cur !== null && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, p)) cur = cur[p]; else return false;
  }
  return true;
}
function get(data, path) { let cur = data; for (const p of path) { if (cur === null || typeof cur !== 'object') return undefined; cur = cur[p]; } return cur; }
function set(target, path, value) {
  let cur = target;
  path.forEach((p, i) => {
    if (i === path.length - 1) { cur[p] = value; return; }
    if (cur[p] === undefined || cur[p] === null || typeof cur[p] !== 'object') cur[p] = /^\d+$/.test(path[i + 1]) ? [] : {};
    cur = cur[p];
  });
}

/** expand `a.*.b` against data into concrete paths (arrays of segments). */
function expand(pattern, data) {
  let paths = [[]];
  for (const seg of pattern.split('.')) {
    const next = [];
    for (const base of paths) {
      if (seg === '*') {
        const node = get(data, base);
        if (Array.isArray(node)) node.forEach((_, i) => next.push([...base, String(i)]));
        else if (isPlainObject(node)) Object.keys(node).forEach((k) => next.push([...base, k]));
      } else next.push([...base, seg]);
    }
    paths = next;
  }
  return paths;
}

function parseRules(r) {
  const list = Array.isArray(r) ? r : String(r).split('|');
  return list.map((x) => {
    const s = String(x); const i = s.indexOf(':');
    return i === -1 ? { name: s, params: [] } : { name: s.slice(0, i), params: s.slice(i + 1).split(',') };
  });
}

function wildcardToRegex(p) { return new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'); }

function sizeType(rules, value) {
  const names = rules.map((r) => r.name);
  if (names.includes('numeric') || names.includes('integer')) return 'numeric';
  if (names.includes('array')) return 'array';
  if (names.includes('string')) return 'string';
  if (typeof value === 'number') return 'numeric';
  if (Array.isArray(value)) return 'array';
  return 'string';
}
function sizeOf(type, value) {
  if (type === 'numeric') return Number(value);
  if (type === 'array') return Array.isArray(value) ? value.length : (isPlainObject(value) ? Object.keys(value).length : 0);
  if (value === null || value === undefined) return 0;
  return strlen(typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
}

function emptyForRequired(v) {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

function displayAttribute(attr, attributes) {
  if (attributes && attributes[attr] !== undefined) return attributes[attr];
  return attr.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().replace(/_/g, ' ');
}

function customMessage(messages, attr, rule, type) {
  if (messages[`${attr}.${rule}`]) return messages[`${attr}.${rule}`];
  for (const [pat, msg] of Object.entries(messages)) {
    if (pat.includes('*') && wildcardToRegex(pat).test(`${attr}.${rule}`)) return msg;
  }
  return null;
}

/**
 * Run validation. Returns {errors, fails, validated}. `errors` = {attr: [msg]}.
 * @param data   merged input
 * @param rules  {'f.*': ['nullable','max:500'], ...}
 */
function make(data, rules, messages = {}, attributes = {}) {
  const errors = {};
  const validated = {};
  const add = (attr, msg) => { (errors[attr] = errors[attr] || []).push(msg); };

  for (const [pattern, ruleDef] of Object.entries(rules)) {
    const parsed = parseRules(ruleDef);
    const nullable = parsed.some((r) => r.name === 'nullable');
    const implicit = parsed.some((r) => r.name === 'required');
    let targets = expand(pattern, data);
    if (!pattern.includes('*') && targets.length === 0) targets = [pattern.split('.')];
    for (const path of targets) {
      const attr = path.join('.');
      const present = has(data, path);
      const value = present ? get(data, path) : undefined;
      if (present) set(validated, path, value);
      const blank = typeof value === 'string' && value.trim() === '';
      if (!present && !implicit) continue;
      if (blank && !implicit) continue;
      if (value === null && nullable) continue;
      const fail = (rule, params, type) => {
        let msg = customMessage(messages, attr, rule, type);
        if (!msg) { const base = MSG[rule]; msg = typeof base === 'object' ? base[type] : base; }
        msg = msg.replace(':attribute', displayAttribute(attr, attributes)).replace(':min', params[0]).replace(':max', params[0]);
        add(attr, msg);
      };
      let stop = false;
      for (const { name, params } of parsed) {
        if (stop) break;
        switch (name) {
          case 'required': if (emptyForRequired(value)) { fail('required', params); stop = true; } break; // Laravel stops at a failed implicit rule
          case 'string': if (typeof value !== 'string') fail('string', params); break;
          case 'array': if (!(Array.isArray(value) || isPlainObject(value))) fail('array', params); break;
          case 'boolean': if (![true, false, 1, 0, '1', '0'].includes(value)) fail('boolean', params); break;
          case 'integer': if (!(typeof value === 'number' ? Number.isInteger(value) : /^[+-]?\d+$/.test(String(value)))) fail('integer', params); break;
          case 'email': if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail('email', params); break;
          case 'confirmed': { const c = get(data, [...path.slice(0, -1), `${path[path.length - 1]}_confirmation`]); if (c !== value) fail('confirmed', params); break; }
          case 'min': { const t = sizeType(parsed, value); if (sizeOf(t, value) < Number(params[0])) fail('min', params, t); break; }
          case 'max': { const t = sizeType(parsed, value); if (sizeOf(t, value) > Number(params[0])) fail('max', params, t); break; }
          default: break; // nullable & unknown rules
        }
      }
    }
  }
  return { errors, fails: Object.keys(errors).length > 0, validated };
}

/** Throws ValidationError when invalid; otherwise returns the validated data (only keys covered by the rules). */
function validate(data, rules, messages = {}, attributes = {}) {
  const r = make(data, rules, messages, attributes);
  if (r.fails) throw new ValidationError(r.errors);
  return r.validated;
}

/** Laravel Request::boolean() / `boolean` cast of a value. */
function toBoolean(v) { return [true, 1, '1', 'true', 'on', 'yes'].includes(typeof v === 'string' ? v.toLowerCase() : v); }

module.exports = { ValidationError, make, validate, toBoolean, MSG };
