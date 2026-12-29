'use strict';
/** Admin > Pricing > Household Setup: catalogue items (with estimate values) and service zones. Writes need the "tariff" permission. */
const Portal = require('../support/Portal');
const P = require('../services/Pricing');
const HH = require('../services/Household');
const { sequelize } = require('../models');

const BASE = '/admin/pricing/household-setup';
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => String(v == null ? '' : v).trim();

function itemFields(b) {
  const e = []; const out = { name_en: str(b.name_en).slice(0, 120), name_fr: str(b.name_fr).slice(0, 120) || null, name_ar: str(b.name_ar).slice(0, 120) || null, image: str(b.image).slice(0, 500) || null, category: str(b.category),
    active: !!b.active, oversized: !!b.oversized, fragile: !!b.fragile, sort_order: parseInt(b.sort_order, 10) || 0 };
  if (!out.name_en) e.push('The English name is required.');
  if (!HH.CATEGORIES[out.category]) e.push('Choose a category.');
  if (out.image && !/^(https:\/\/|\/)/.test(out.image)) e.push('The image must be an https:// address or a path starting with /.');
  for (const k of ['weight_min_kg', 'weight_max_kg', 'volume_min_m3', 'volume_max_m3']) {
    out[k] = str(b[k]) === '' ? null : Number(b[k]);
    if (out[k] !== null && !(out[k] >= 0 && out[k] < 1e6)) e.push(`${k} must be a number of 0 or more.`);
  }
  for (const [a, z] of [['weight_min_kg', 'weight_max_kg'], ['volume_min_m3', 'volume_max_m3']]) if (out[a] !== null && out[z] !== null && out[a] > out[z]) e.push(`${a} cannot be more than ${z}.`);
  return { out, error: e.join(' ') };
}
const save = async (table, id, data) => {
  const keys = Object.keys(data);
  if (id) return run(`UPDATE ${table} SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :now WHERE id = :id`, { ...data, now: new Date(), id });
  return run(`INSERT INTO ${table} (${keys.join(', ')}, created_at, updated_at) VALUES (${keys.map((k) => `:${k}`).join(', ')}, :now, :now)`, { ...data, now: new Date() });
};
/** Every zone change is a new version; bookings keep the version they were classified with. */
async function newZoneVersion(userId) {
  const zones = await q('SELECT id, code, name, polygon, active FROM service_zones ORDER BY id');
  await save('service_zone_versions', null, { snapshot: JSON.stringify(zones), created_by: userId || null });
}

module.exports = (r, auth, gate) => {
  const write = (req, res, next) => (P.can(req.user, 'tariff') ? next() : res.status(403).render('auth/denied', { code: 403 }));
  const back = (res, msg, err) => res.redirect(`${BASE}?${err ? 'error' : 'ok'}=${encodeURIComponent(msg)}`);
  const wrap = (fn) => (req, res, next) => fn(req, res).catch((e) => (e.status === 422 ? back(res, Object.values(e.errors || {}).flat().join(' ') || e.message, true) : next(e)));

  r.get(BASE, auth, gate, async (req, res, next) => {
    try {
      const m = await Portal.module('pricing'); if (!m) return next();
      const items = await q('SELECT * FROM household_catalogue ORDER BY sort_order, id');
      const zones = (await q('SELECT * FROM service_zones ORDER BY id')).map((z) => ({ ...z, points: JSON.parse(z.polygon).map((p) => p.join(',')).join('\n') }));
      const [v] = await q('SELECT MAX(id) v FROM service_zone_versions');
      return res.render('screens/household-setup', { module: 'pricing', mod: m, slug: 'household-setup', screen: { title: 'Household Setup' }, dash: null, items, zones, version: v && v.v, categories: HH.CATEGORIES, canWrite: P.can(req.user, 'tariff'), ok: str(req.query.ok), error: str(req.query.error) });
    } catch (e) { return next(e); }
  });

  r.post(`${BASE}/items`, auth, gate, write, wrap(async (req, res) => {
    const b = req.body || {}; const { out, error } = itemFields(b); if (error) return back(res, error, true);
    const id = /^\d+$/.test(str(b.id)) ? Number(b.id) : null;
    if (!id) out.code = `${out.name_en.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40)}_${Date.now().toString(36)}`;
    await save('household_catalogue', id, out); return back(res, 'Item saved.');
  }));

  r.post(`${BASE}/zones`, auth, gate, write, wrap(async (req, res) => {
    const b = req.body || {}; const name = str(b.name).slice(0, 120); const code = str(b.code).slice(0, 40).toUpperCase();
    if (!name || !code) return back(res, 'The zone name and code are required.', true);
    const polygon = JSON.stringify(HH.parsePolygon(b.polygon));
    const id = /^\d+$/.test(str(b.id)) ? Number(b.id) : null;
    const [dup] = await q('SELECT id FROM service_zones WHERE code = :c', { c: code });
    if (dup && Number(dup.id) !== id) return back(res, 'That zone code is already used.', true);
    await save('service_zones', id, { name, code, polygon, active: !!b.active });
    await newZoneVersion(req.user && req.user.id); return back(res, 'Zone saved.');
  }));
};
