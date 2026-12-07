'use strict';
/**
 * Shared helpers for the ported DB services (Billing, Customs, DriverPayouts, Payouts, Expenses, Support, Workflow).
 * Mirrors the tiny private helpers each PHP service had (fail/pick/oneOf) plus Eloquent idioms
 * (findOrFail, lockForUpdate, DB::transaction, withTrashed()->max('id'), Carbon::parse...).
 */
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
dayjs.extend(utc);
const php = require('./compat');
const requestContext = require('../support/requestContext');

const models = () => require('../models');

/** (string) cast */
function str(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  return String(v);
}
/** PHP truthiness */
const truthy = (v) => !php.empty(v);
/** `$a ?? $b` */
const nn = (v, d) => (v === null || v === undefined ? d : v);
/** strict id equality ($a !== $b on ints; bigint columns may come back as strings) */
const sameId = (a, b) => (a === null || a === undefined || b === null || b === undefined) ? a === b : String(a) === String(b);

/** throw ValidationException::withMessages(['f' => $msg]) */
function fail(msg) {
  const { ValidationError } = require('./HttpError');
  if (typeof ValidationError.withMessages === 'function') throw ValidationError.withMessages({ f: msg });
  throw new ValidationError({ f: [msg] });
}
function pick(v, label, allowed, def = null) {
  v = php.trim(str(v));
  v = v === '' ? def : v;
  allowed.includes(v) || fail(`${label} must be one of: ${allowed.join(', ')}.`);
  return v;
}
const oneOf = (v, label, allowed) => { v = str(v); allowed.includes(v) || fail(`${label} must be one of: ${allowed.join(', ')}.`); return v; };

/** Model::findOrFail (404 like Laravel's ModelNotFoundException rendering) */
async function findOrFail(Model, id, opts = {}) {
  const r = await Model.findByPk(id, opts);
  if (!r) {
    const { HttpError } = require('./HttpError');
    throw new HttpError(404, `No query results for model [App\Models\${Model.name}] ${id}`);
  }
  return r;
}
/** { transaction, lock } options == lockForUpdate() */
const lock = (t, extra = {}) => ({ transaction: t, lock: t.LOCK.UPDATE, ...extra });

/** DB::transaction(fn): joins an outer transaction when one is passed. */
async function transaction(fn, outer = null) {
  if (outer) return fn(outer);
  return models().sequelize.transaction((t) => fn(t));
}
/** (int) Model::withTrashed()->max('id') */
async function maxId(Model, t) {
  const m = await Model.max('id', { paranoid: false, transaction: t });
  return php.intval(m);
}

/** today(): UTC midnight (app timezone is UTC) as 'YYYY-MM-DD' holder */
const todayYmd = () => dayjs.utc().format('YYYY-MM-DD');
/** Normalise a DATE/DATEONLY/datetime attribute value to 'YYYY-MM-DD'. */
function ymd(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return dayjs(v).format('YYYY-MM-DD');
}
/** Carbon::parse($v)->startOfDay() -> 'YYYY-MM-DD'; throws like Carbon on garbage. */
function parseDay(v) {
  const s = str(v).trim();
  let d = /^\d{4}-\d{2}-\d{2}/.test(s) ? dayjs.utc(s.slice(0, 10)) : null;
  if (!d || !d.isValid()) {
    const j = new Date(s);
    if (s === '' || isNaN(j.getTime())) throw new Error(`Could not parse '${s}'`);
    d = dayjs.utc(`${j.getFullYear()}-${String(j.getMonth() + 1).padStart(2, '0')}-${String(j.getDate()).padStart(2, '0')}`);
  }
  return d.format('YYYY-MM-DD');
}
/** Carbon::isFuture() on a start-of-day date */
const isFutureDay = (ymdStr) => dayjs.utc(ymdStr).valueOf() > Date.now();
/** ->format('M d, Y') */
const fmtMdY = (v) => dayjs.utc(ymd(v)).format('MMM DD, YYYY');

const authUser = () => requestContext.user();
async function gateAllows(user, ability) {
  const gate = require('../policies/gate');
  return !!(user && await gate.allows(user, ability));
}
/** FooEvent::dispatch(...args): same as the event class's dispatch(), but the open transaction is attached as event.transaction. */
async function dispatchEvent(name, arg, t = null) {
  const Cls = require('../events/' + name);
  const ev = new Cls(arg);
  if (t) ev.transaction = t;
  return require('../events/dispatcher').dispatch(Cls.eventName, ev);
}

module.exports = { models, str, truthy, nn, sameId, fail, pick, oneOf, findOrFail, lock, transaction, maxId,
  todayYmd, ymd, parseDay, isFutureDay, fmtMdY, authUser, gateAllows, dispatchEvent, dayjs, php };
