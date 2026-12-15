'use strict';
/** Master Data -> Partner options: business types and KYC document types, per country ('*' = default list). */
const PM = require('../services/PartnerMaster');
const err = (res, e) => res.status(e.status || 500).json({ message: e.message });
module.exports = {
  async page(query) {
    const kind = PM.KINDS.includes(query.kind) ? query.kind : 'business_type';
    const country = query.country || '';
    return { kind, country, rows: await PM.list(kind, country || null), countries: (await PM.list(kind, null)).map((r) => r.country).filter((v, i, a) => a.indexOf(v) === i) };
  },
  async save(req, res) { try { res.json({ ok: true, option: await PM.save(req.body || {}) }); } catch (e) { err(res, e); } },
  async remove(req, res) { try { await PM.remove(Number(req.params.id)); res.json({ ok: true }); } catch (e) { err(res, e); } },
};
