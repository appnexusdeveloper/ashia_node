'use strict';
/** Master Data -> Country, State & City. Countries come from the built-in dataset; states/cities can be added/edited/disabled here. */
const G = require('../services/GeoMaster');
const L = require('../services/Locations');
const err = (res, e) => res.status(e.status || 500).json({ message: e.message });
module.exports = {
  async page(query) {
    const tab = ['countries', 'states', 'cities'].includes(query.tab) ? query.tab : 'states';
    const base = { tab, q: query, countries: G.activeCountries() };
    if (tab === 'countries') { const s = String(query.search || '').toLowerCase(); return { ...base, rows: G.countryRows().filter((c) => !s || c.name.toLowerCase().includes(s) || c.code.toLowerCase() === s) }; }
    const out = await G.list(tab === 'cities' ? 'city' : 'state', { search: query.search, country: query.country || undefined, status: query.status, page: query.page, sort: query.sort, dir: query.dir });
    return { ...base, ...out };
  },
  async data(req, res) { try { res.json({ ok: true, ...(await G.list(req.params.kind === 'cities' ? 'city' : 'state', req.query)) }); } catch (e) { err(res, e); } },
  async saveState(req, res) { try { res.json({ ok: true, ...(await G.saveState(req.body || {})) }); } catch (e) { err(res, e); } },
  async saveCity(req, res) { try { res.json({ ok: true, ...(await G.saveCity(req.body || {})) }); } catch (e) { err(res, e); } },
  async toggleCountry(req, res) { try { res.json({ ok: true, ...(await G.toggleCountry(req.params.code)) }); } catch (e) { err(res, e); } },
  async exportCsv(req, res) { try { const k = ['countries', 'cities'].includes(req.params.kind) ? req.params.kind : 'states'; res.set('Content-Type', 'text/csv; charset=utf-8'); res.set('Content-Disposition', `attachment; filename="geo_${k}.csv"`); res.send(await G.exportCsv(k)); } catch (e) { err(res, e); } },
  async importCsv(req, res) { try { const k = req.params.kind === 'cities' ? 'cities' : 'states'; const text = (req.body && (req.body.csv || req.body.data)) || ''; res.json({ ok: true, ...(await G.importCsv(k, text)) }); } catch (e) { err(res, e); } },
  async toggle(req, res) { try { res.json({ ok: true, ...(await G.toggle(req.params.kind === 'cities' ? 'city' : 'state', req.params.id)) }); } catch (e) { err(res, e); } },
};
