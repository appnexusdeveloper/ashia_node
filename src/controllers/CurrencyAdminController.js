'use strict';
/** Master Data -> Currency & Exchange Rate Management (real table, dated rates, base currency). */
const C = require('../services/Currencies');
const CR = require('../support/CurrencyRule');

const errOut = (res, e) => res.status(e.status || 500).json({ message: e.message });
module.exports = {
  async page() {
    const rows = await C.list(); const base = rows.find((r) => r.is_base) || null;
    const last = rows.map((r) => String(r.rate_date).slice(0, 10)).sort().pop() || null;
    return { rows, base, last, international: CR.INTERNATIONAL, history: await C.history((base || { code: 'USD' }).code === 'USD' ? 'XAF' : 'USD').catch(() => []) };
  },
  async save(req, res) { try { res.json({ ok: true, currency: await C.upsert(req.user, req.body || {}) }); } catch (e) { errOut(res, e); } },
  async base(req, res) { try { res.json({ ok: true, currencies: await C.setBase(req.user, (req.body || {}).code) }); } catch (e) { errOut(res, e); } },
  async history(req, res) { try { res.json(await C.history(req.params.code)); } catch (e) { errOut(res, e); } },
  async list(req, res) { res.json({ base: await C.baseCode(), currencies: await C.list() }); },
};
