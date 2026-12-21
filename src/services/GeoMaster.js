'use strict';
/** Admin-managed states/cities (tables geo_states, geo_cities) layered on the built-in dataset in services/Locations. */
const { sequelize } = require('../models');
const L = require('./Locations');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const STATUS = ['Active', 'Disabled'];

function country(v) { const c = L.resolveCountry(v); if (!c) throw new HttpError(422, 'Unknown country.'); return c; }
const assertActive = (c) => { if (disabledSet().has(c.code)) throw new HttpError(422, c.name + ' is disabled in Master Data.'); };
function disabledSet() { return disabled; }
/** Custom states for a country: [{code,name,status}] */
const customStates = (cc, onlyActive) => q(`SELECT id, code, name, status FROM geo_states WHERE country_code = :cc ${onlyActive ? "AND status = 'Active'" : ''} ORDER BY name`, { cc });

/** Built-in + active custom states for a country (used by the public cascade API). */
async function states(cc) {
  const base = L.states(cc); if (!base) return null;
  const c = L.resolveCountry(cc); const have = new Set(base.map((s) => s.code.toUpperCase()));
  const extra = (await customStates(c.code, true)).filter((s) => !have.has(s.code.toUpperCase())).map((s) => ({ code: s.code, name: s.name }));
  return [...base, ...extra].sort((a, b) => a.name.localeCompare(b.name));
}
/** Built-in + active custom cities. null = unknown country, undefined = unknown state. */
async function cities(cc, stateCode) {
  const c = L.resolveCountry(cc); if (!c) return null;
  const sl = await states(c.code); let st = null;
  if (stateCode) { const s = String(stateCode).trim().toLowerCase(); st = sl.find((x) => x.code.toLowerCase() === s || x.name.toLowerCase() === s); if (!st) return undefined; }
  else if (sl.length) return [];
  const base = L.cities(c.code, st && L.states(c.code).some((x) => x.code === st.code) ? st.code : undefined) || [];
  const extra = await q(`SELECT name FROM geo_cities WHERE country_code = :cc AND status = 'Active' AND ${st ? 'state_code = :sc' : 'state_code IS NULL'}`, { cc: c.code, sc: st ? st.code : null });
  const seen = new Set(); return [...(st && !L.states(c.code).some((x) => x.code === st.code) ? [] : base), ...extra].filter((x) => { const k = x.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => a.name.localeCompare(b.name)).map((x) => ({ name: x.name }));
}
/** Backend check that country/state/city belong together. Blank state/city are allowed. Throws 422. */
async function validate({ country: cc, state, city }) {
  const c = L.resolveCountry(cc); if (!c) throw new HttpError(422, 'Unknown country.');
  assertActive(c);
  if (state) { const sl = await states(c.code); if (!sl.some((s) => s.code.toLowerCase() === String(state).toLowerCase() || s.name.toLowerCase() === String(state).toLowerCase())) throw new HttpError(422, 'State/region does not belong to the selected country.'); }
  if (city) { const cl = await cities(c.code, state || undefined); if (cl && cl.length && !cl.some((x) => x.name.toLowerCase() === String(city).toLowerCase())) throw new HttpError(422, 'City does not belong to the selected state/country.'); }
  return true;
}

async function list(kind, { search, country: cc, status, page = 1, per = 20, sort = 'name', dir = 'asc' } = {}) {
  const t = kind === 'city' ? 'geo_cities' : 'geo_states'; const w = ['1=1']; const r = {};
  if (cc) { w.push('country_code = :cc'); r.cc = country(cc).code; }
  if (status && STATUS.includes(status)) { w.push('status = :st'); r.st = status; }
  if (search) { w.push('LOWER(name) LIKE :s'); r.s = `%${String(search).toLowerCase()}%`; }
  const col = ['name', 'country_code', 'status', 'created_at'].includes(sort) ? sort : 'name'; const d = dir === 'desc' ? 'DESC' : 'ASC';
  const p = Math.max(1, Number(page) || 1); const pp = Math.min(100, Math.max(1, Number(per) || 20));
  const [{ n }] = await q(`SELECT COUNT(*) n FROM ${t} WHERE ${w.join(' AND ')}`, r);
  const rows = await q(`SELECT * FROM ${t} WHERE ${w.join(' AND ')} ORDER BY ${col} ${d} LIMIT ${pp} OFFSET ${(p - 1) * pp}`, r);
  return { rows, total: Number(n), page: p, per: pp };
}

async function saveState(b) {
  const c = country(b.country); const name = clean(b.name, 120); const code = clean(b.code, 12).toUpperCase(); const status = STATUS.includes(b.status) ? b.status : 'Active';
  if (!name || !code) throw new HttpError(422, 'State name and code are required.');
  const id = Number(b.id) || 0; const now = new Date();
  const dup = await q('SELECT id FROM geo_states WHERE country_code = :cc AND (UPPER(code) = :code OR LOWER(name) = :nm) AND id <> :id', { cc: c.code, code, nm: name.toLowerCase(), id });
  if (dup.length || (L.states(c.code) || []).some((s) => s.code.toUpperCase() === code || s.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'This state/region already exists for the country.');
  if (id) { await run('UPDATE geo_states SET name = :name, code = :code, status = :status, updated_at = :now WHERE id = :id AND country_code = :cc', { name, code, status, now, id, cc: c.code }); return { id }; }
  await run('INSERT INTO geo_states (country_code, code, name, status, created_at, updated_at) VALUES (:cc, :code, :name, :status, :now, :now)', { cc: c.code, code, name, status, now });
  return { ok: true };
}

async function saveCity(b) {
  const c = country(b.country); const name = clean(b.name, 120); const status = STATUS.includes(b.status) ? b.status : 'Active'; const postal = clean(b.postal_code, 20) || null;
  if (!name) throw new HttpError(422, 'City name is required.');
  let sc = null;
  if (b.state) { const sl = await states(c.code); const s = sl.find((x) => x.code.toLowerCase() === String(b.state).toLowerCase() || x.name.toLowerCase() === String(b.state).toLowerCase()); if (!s) throw new HttpError(422, 'State/region does not belong to the selected country.'); sc = s.code; }
  else if ((await states(c.code)).length) throw new HttpError(422, 'This country has states/regions; select one.');
  const id = Number(b.id) || 0; const now = new Date();
  const dup = await q('SELECT id FROM geo_cities WHERE country_code = :cc AND COALESCE(state_code, \'\') = :sc AND LOWER(name) = :nm AND id <> :id', { cc: c.code, sc: sc || '', nm: name.toLowerCase(), id });
  const builtin = sc || !(await states(c.code)).length ? ((L.cities(c.code, sc || undefined) || []).some((x) => x.name.toLowerCase() === name.toLowerCase())) : false;
  if (dup.length || builtin) throw new HttpError(409, 'This city already exists in that location.');
  if (id) { await run('UPDATE geo_cities SET name = :name, state_code = :sc, postal_code = :postal, status = :status, updated_at = :now WHERE id = :id AND country_code = :cc', { name, sc, postal, status, now, id, cc: c.code }); return { id }; }
  await run('INSERT INTO geo_cities (country_code, state_code, name, postal_code, status, created_at, updated_at) VALUES (:cc, :sc, :name, :postal, :status, :now, :now)', { cc: c.code, sc, name, postal, status, now });
  return { ok: true };
}

async function toggle(kind, id) {
  const t = kind === 'city' ? 'geo_cities' : 'geo_states'; const [row] = await q(`SELECT id, status FROM ${t} WHERE id = :id`, { id: Number(id) });
  if (!row) throw new HttpError(404, 'Record not found.');
  const next = row.status === 'Active' ? 'Disabled' : 'Active'; await run(`UPDATE ${t} SET status = :next, updated_at = :now WHERE id = :id`, { next, now: new Date(), id: row.id }); return { status: next };
}

/* ---- country activation ---- */
let disabled = new Set();
async function refreshCountries() { try { disabled = new Set((await q("SELECT country_code FROM geo_country_status WHERE status = 'Disabled'")).map((r) => r.country_code)); } catch (e) { /* table not migrated yet */ } return disabled; }
const isCountryActive = (cc) => { const c = L.resolveCountry(cc); return !!c && !disabled.has(c.code); };
const activeCountries = () => L.countries().filter((c) => !disabled.has(c.code));
const countryRows = () => L.countries().map((c) => ({ ...c, status: disabled.has(c.code) ? 'Disabled' : 'Active' }));
async function toggleCountry(cc) {
  const c = country(cc); const next = disabled.has(c.code) ? 'Active' : 'Disabled'; const now = new Date();
  const ex = await q('SELECT id FROM geo_country_status WHERE country_code = :cc', { cc: c.code });
  if (ex.length) await run('UPDATE geo_country_status SET status = :next, updated_at = :now WHERE country_code = :cc', { next, now, cc: c.code });
  else await run('INSERT INTO geo_country_status (country_code, status, created_at, updated_at) VALUES (:cc, :next, :now, :now)', { cc: c.code, next, now });
  await refreshCountries(); return { status: next };
}

/* ---- CSV export / import (custom states + cities) ---- */
const esc = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
async function exportCsv(kind) {
  if (kind === 'countries') return 'code,name,dial_code,currency,status\n' + countryRows().map((c) => [c.code, c.name, c.phone_code, c.currency, c.status].map(esc).join(',')).join('\n');
  if (kind === 'cities') return 'country,state,name,postal_code,status\n' + (await q('SELECT * FROM geo_cities ORDER BY country_code, name')).map((r) => [r.country_code, r.state_code, r.name, r.postal_code, r.status].map(esc).join(',')).join('\n');
  return 'country,code,name,status\n' + (await q('SELECT * FROM geo_states ORDER BY country_code, name')).map((r) => [r.country_code, r.code, r.name, r.status].map(esc).join(',')).join('\n');
}
function parseCsv(text) {
  const rows = []; let row = [], cur = '', inq = false; const t = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) { const ch = t[i];
    if (inq) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else inq = false; } else cur += ch; }
    else if (ch === '"') inq = true; else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((x) => x.trim())) rows.push(row); row = []; }
    else cur += ch; }
  row.push(cur); if (row.some((x) => x.trim())) rows.push(row); return rows;
}
/** Rows are validated one by one; bad rows are reported, good rows saved. */
async function importCsv(kind, text) {
  const rows = parseCsv(text); if (rows.length < 2) throw new HttpError(422, 'The file has no data rows.');
  if (rows.length > 2001) throw new HttpError(422, 'Too many rows (max 2000 per import).');
  const head = rows[0].map((h) => h.trim().toLowerCase()); const out = { imported: 0, failed: [] };
  for (let i = 1; i < rows.length; i++) {
    const o = {}; head.forEach((h, k) => { o[h] = (rows[i][k] || '').trim(); });
    try { if (kind === 'cities') await saveCity({ country: o.country, state: o.state, name: o.name, postal_code: o.postal_code, status: o.status }); else await saveState({ country: o.country, code: o.code, name: o.name, status: o.status }); out.imported++; }
    catch (e) { out.failed.push({ line: i + 1, message: e.message }); }
  }
  return out;
}
module.exports = { refreshCountries, isCountryActive, activeCountries, countryRows, toggleCountry, exportCsv, importCsv, states, cities, validate, list, saveState, saveCity, toggle, customStates };
