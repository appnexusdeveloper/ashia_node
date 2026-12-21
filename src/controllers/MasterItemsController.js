'use strict';
/** Master Data -> Service categories / Cargo types / Vehicle types (typed master_items). */
const M = require('../services/MasterItems');
const { requireChange } = require('../policies/MasterAbilities');
const err = (res, e) => res.status(e.status || 500).json({ message: e.message, errors: e.errors || undefined });
module.exports = {
  async page(slug, query) {
    const s = M.spec(slug); const out = await M.list(slug, query); const fields = [];
    for (const fd of s.fields) fields.push(fd.optionsFrom ? { ...fd, options: await M.options(fd.optionsFrom) } : fd);
    let view = null; if (query.view) { try { const r = await M.get(slug, query.view); view = { ...r, history: await M.history(r.id) }; } catch (e) { view = null; } }
    const partners = s.autoName ? await require('../models').sequelize.query("SELECT id, name FROM transporters WHERE deleted_at IS NULL AND status = 'Active' ORDER BY name", { type: 'SELECT' }) : [];
    return { slug, title: s.title, auto: !!s.autoName, partners, fields, q: query, view, ...out };
  },
  /** GET /admin/master/lookup/{partners|tax|documents|vehicle-capacity|cargo}: live master data for booking/quotation/shipment forms. */
  async lookup(req, res) { try { const q = req.query; const w = req.params.what; let data;
    if (w === 'partners') data = await M.eligiblePartners({ country: q.country, service: q.service, mode: q.mode, date: q.date });
    else if (w === 'tax') data = await M.taxFor({ country: q.country, state: q.state, service: q.service, mode: q.mode, date: q.date });
    else if (w === 'documents') data = await M.requiredDocuments({ country: q.country, service: q.service, mode: q.mode, cargo: q.cargo, date: q.date });
    else if (w === 'vehicle-capacity') data = { capacity_kg: await M.vehicleCapacityKg(q.type) };
    else if (w === 'cargo') data = await M.cargoRule(q.name);
    else return res.status(404).json({ message: 'Unknown lookup.' });
    return res.json({ ok: true, data }); } catch (e) { return err(res, e); } },
  async data(req, res) { try { res.json({ ok: true, ...(await M.list(req.params.slug, req.query)) }); } catch (e) { err(res, e); } },
  async show(req, res) { try { const r = await M.get(req.params.slug, req.params.id); res.json({ ok: true, item: r, history: await M.history(r.id) }); } catch (e) { err(res, e); } },
  async save(req, res) { try { requireChange(req.user, req.params.slug); res.json({ ok: true, ...(await M.save(req.params.slug, req.body || {}, req.user && req.user.id)) }); } catch (e) { err(res, e); } },
  async toggle(req, res) { try { requireChange(req.user, req.params.slug); res.json({ ok: true, ...(await M.toggle(req.params.slug, req.params.id, req.user && req.user.id)) }); } catch (e) { err(res, e); } },
  async remove(req, res) { try { requireChange(req.user, req.params.slug); res.json({ ok: true, ...(await M.remove(req.params.slug, req.params.id, req.user && req.user.id)) }); } catch (e) { err(res, e); } },
};
