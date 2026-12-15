'use strict';
/** Admin-managed partner master data per country: business types and KYC document types (Master Data -> Partner options). '*' = default list. */
const { sequelize } = require('../models');
const M = require('../support/PartnerReference');
const HttpError = require('../utils/HttpError').HttpError;

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const KINDS = ['business_type', 'document_type'];
const iso = (c) => { const v = String(c || '').trim(); if (!v || v === '*') return '*'; return require('../support/CountryCurrency').iso2(v) || v.toUpperCase().slice(0, 2); };
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 't';

/** Seed rows from the code defaults (idempotent). */
async function seed() {
  const [{ n }] = await q('SELECT COUNT(*) n FROM partner_master_options'); if (Number(n) > 0) return;
  const now = new Date(); const rows = [];
  const add = (kind, country, list) => list.forEach((x, i) => rows.push({ kind, country, code: x.code, name: x.name, required: !!x.required, status: 'Active', sort: i, created_at: now, updated_at: now }));
  add('business_type', '*', M.businessTypes); for (const [c, l] of Object.entries(M.BUSINESS_TYPES_BY)) add('business_type', c, l);
  add('document_type', '*', M.documentTypes); for (const [c, l] of Object.entries(M.DOCS_BY)) add('document_type', c, l);
  if (rows.length) await sequelize.getQueryInterface().bulkInsert('partner_master_options', rows);
}

let seeded = false; const ensure = async () => { if (!seeded) { await seed(); seeded = true; } };
/** Active options for a country (falls back to the '*' list). */
async function types(kind, country) {
  await ensure();
  const c = iso(country);
  const get = async (k) => (await q("SELECT code, name, required FROM partner_master_options WHERE kind=:k AND country=:c AND status='Active' ORDER BY sort, id", { k: kind, c: k })).map((r) => ({ code: r.code, name: r.name, ...(kind === 'document_type' ? { required: bool(r.required) } : {}) }));
  let out = c !== '*' ? await get(c) : []; if (!out.length) out = await get('*');
  if (!out.length) out = kind === 'business_type' ? M.businessTypesFor(country) : M.documentTypesFor(country);
  return out;
}
const allCodes = async (kind) => { await ensure(); const r = await q("SELECT DISTINCT code FROM partner_master_options WHERE kind=:k AND status='Active'", { k: kind }); const s = new Set(r.map((x) => x.code)); for (const x of kind === 'business_type' ? M.allBusinessTypes() : M.allDocumentTypes()) s.add(x.code); return s; };
const nameOf = async (kind, code) => { const r = (await q('SELECT name FROM partner_master_options WHERE kind=:k AND code=:c ORDER BY id LIMIT 1', { k: kind, c: code }))[0]; if (r) return r.name; return ((kind === 'business_type' ? M.allBusinessTypes() : M.allDocumentTypes()).find((x) => x.code === code) || {}).name || code; };

const list = async (kind, country) => { await ensure(); return q(`SELECT * FROM partner_master_options WHERE kind=:k ${country ? 'AND country=:c' : ''} ORDER BY country, sort, id`, { k: kind, c: iso(country) }); };
async function save(b) {
  const kind = String(b.kind || ''); if (!KINDS.includes(kind)) throw new HttpError(422, 'Unknown option kind.');
  const code = String(b.code || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 60); const name = String(b.name || '').trim().slice(0, 160);
  if (!code) throw new HttpError(422, 'A code is required.'); if (!name) throw new HttpError(422, 'A name is required.');
  const country = iso(b.country); const status = b.status === 'Disabled' ? 'Disabled' : 'Active'; const now = new Date();
  const ex = (await q('SELECT id FROM partner_master_options WHERE kind=:k AND country=:c AND code=:cd', { k: kind, c: country, cd: code }))[0];
  const p = { k: kind, c: country, cd: code, n: name, r: kind === 'document_type' && bool(b.required), s: status, t: now };
  if (ex) await run('UPDATE partner_master_options SET name=:n, required=:r, status=:s, updated_at=:t WHERE id=:i', { ...p, i: ex.id });
  else await run('INSERT INTO partner_master_options (kind,country,code,name,required,status,sort,created_at,updated_at) VALUES (:k,:c,:cd,:n,:r,:s,100,:t,:t)', p);
  return (await q('SELECT * FROM partner_master_options WHERE kind=:k AND country=:c AND code=:cd', { k: kind, c: country, cd: code }))[0];
}
async function remove(id) { await run("UPDATE partner_master_options SET status='Disabled', updated_at=:t WHERE id=:i", { t: new Date(), i: id }); }

module.exports = { seed, types, allCodes, nameOf, list, save, remove, KINDS };
