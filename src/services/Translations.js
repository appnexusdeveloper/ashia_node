'use strict';
/** Languages and translation keys/values with fallback to the default language, then to the key itself. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
let ver = 0; const bump = () => { ver += 1; };
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const langs = () => q('SELECT * FROM languages ORDER BY is_default DESC, name');
const defaultLang = async () => { const [d] = await q("SELECT code FROM languages WHERE is_default = :t AND status = 'Active'", { t: true }); return d ? d.code : 'en'; };
async function saveLanguage(b) {
  bump();
  const code = clean(b.code, 10).toLowerCase(); const name = clean(b.name, 80); const locale = clean(b.locale, 20) || code; const dir = b.direction === 'rtl' ? 'rtl' : 'ltr'; const status = b.status === 'Disabled' ? 'Disabled' : 'Active'; const makeDef = b.is_default === true || b.is_default === 'true';
  if (!/^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/.test(code)) throw new HttpError(422, 'Language code must look like "en" or "pt-BR".'); if (!name) throw new HttpError(422, 'Language name is required.');
  const [ex] = await q('SELECT * FROM languages WHERE code = :c', { c: code }); const now = new Date();
  if (ex && ex.is_default && status === 'Disabled') throw new HttpError(422, 'The default language cannot be deactivated.');
  if (makeDef && status === 'Disabled') throw new HttpError(422, 'A disabled language cannot be the default.');
  await sequelize.transaction(async (transaction) => {
    if (makeDef) await sequelize.query('UPDATE languages SET is_default = :f', { replacements: { f: false }, transaction });
    if (ex) await sequelize.query('UPDATE languages SET name=:name, locale=:locale, direction=:dir, status=:status, is_default=:def, updated_at=:now WHERE code=:code', { replacements: { name, locale, dir, status, def: makeDef || !!ex.is_default, now, code }, transaction });
    else await sequelize.query('INSERT INTO languages (code, name, locale, direction, is_default, status, created_at, updated_at) VALUES (:code,:name,:locale,:dir,:def,:status,:now,:now)', { replacements: { code, name, locale, dir, def: makeDef, status, now }, transaction }); });
  return { code };
}
async function saveTranslation(b) {
  bump();
  const lang = clean(b.lang, 10).toLowerCase(); const key = clean(b.key, 160); const value = String(b.value == null ? '' : b.value); const module_ = clean(b.module, 60) || 'general';
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw new HttpError(422, 'Key may contain letters, digits, dot, dash and underscore only.'); if (!value.trim()) throw new HttpError(422, 'Translation value is required.');
  const [l] = await q('SELECT code FROM languages WHERE code = :c', { c: lang }); if (!l) throw new HttpError(422, 'Unknown language.');
  const [ex] = await q('SELECT id FROM translations WHERE lang = :l AND key = :k', { l: lang, k: key }); const now = new Date();
  if (ex) await run('UPDATE translations SET value=:value, module=:m, description=:d, status=:st, updated_at=:now WHERE id=:id', { value, m: module_, d: clean(b.description, 200) || null, st: b.status === 'Disabled' ? 'Disabled' : 'Active', now, id: ex.id });
  else await run('INSERT INTO translations (lang, key, value, module, description, status, created_at, updated_at) VALUES (:l,:k,:value,:m,:d,:st,:now,:now)', { l: lang, k: key, value, m: module_, d: clean(b.description, 200) || null, st: 'Active', now });
  return { ok: true };
}
async function deleteTranslation(lang, key) {
  bump(); await run('DELETE FROM translations WHERE lang = :l AND key = :k', { l: lang, k: key }); return { ok: true }; }
/** Dictionary for a language with fallback applied (missing keys take the default language's text). */
async function dictionary(lang) {
  const [l] = await q("SELECT code, direction FROM languages WHERE code = :c AND status = 'Active'", { c: String(lang || '').toLowerCase() }); if (!l) return null;
  const def = await defaultLang(); const out = {};
  for (const r of await q("SELECT key, value FROM translations WHERE lang = :d AND status = 'Active'", { d: def })) out[r.key] = r.value;
  if (l.code !== def) for (const r of await q("SELECT key, value FROM translations WHERE lang = :d AND status = 'Active'", { d: l.code })) out[r.key] = r.value;
  return { lang: l.code, direction: l.direction, default: def, strings: out };
}
async function t(key, lang) { const d = await dictionary(lang) || await dictionary(await defaultLang()); return (d && d.strings[key]) || key; }
async function list({ lang, search, module: m, missing, page = 1, per = 25 } = {}) {
  const defl = await defaultLang(); const target = lang || defl; const keys = await q('SELECT DISTINCT key FROM translations ORDER BY key'); const all = await q('SELECT * FROM translations');
  const idx = {}; for (const r of all) (idx[r.key] = idx[r.key] || {})[r.lang] = r;
  let rows = keys.map((k) => { const mine = idx[k.key][target]; const ref = idx[k.key][defl] || Object.values(idx[k.key])[0]; return { key: k.key, module: (mine || ref).module, source: ref.value, value: mine ? mine.value : '', status: mine ? mine.status : 'Missing' }; });
  if (search) { const s = search.toLowerCase(); rows = rows.filter((r) => r.key.toLowerCase().includes(s) || r.value.toLowerCase().includes(s) || r.source.toLowerCase().includes(s)); } if (m) rows = rows.filter((r) => r.module === m); if (missing) rows = rows.filter((r) => r.status === 'Missing');
  const p = Math.max(1, Number(page) || 1); const pp = Math.min(100, Math.max(5, Number(per) || 25));
  return { rows: rows.slice((p - 1) * pp, p * pp), total: rows.length, page: p, per: pp, lang: target, default: defl, modules: [...new Set(all.map((r) => r.module))].sort(), totalKeys: keys.length, missingCount: keys.length - all.filter((r) => r.lang === target).length };
}
async function exportLang(lang) { const d = await dictionary(lang); if (!d) throw new HttpError(404, 'Language not found.'); return d.strings; }
async function importLang(lang, obj, module_ = 'imported') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new HttpError(422, 'Provide a JSON object of key: text.'); let n = 0; const bad = [];
  for (const [k, v] of Object.entries(obj)) { try { await saveTranslation({ lang, key: k, value: v, module: module_ }); n++; } catch (e) { bad.push(k); } }
  return { imported: n, skipped: bad };
}
module.exports = { version: () => ver, langs, defaultLang, saveLanguage, saveTranslation, deleteTranslation, dictionary, t, list, exportLang, importLang };
