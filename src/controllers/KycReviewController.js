'use strict';
const { abort } = require('../utils/HttpError');
const { back } = require('../helpers/http');
const Access = require('../support/Access');
const Kyc = require('../services/CustomerKyc');

module.exports = {
  /** Admin-only inline view of an uploaded KYC file (image / PDF). */
  async file(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'customers'))) abort(403);
      const { sequelize } = require('../models');
      const fs = require('node:fs');
      const [d] = await sequelize.query('SELECT file_path, original_name, mime FROM customer_documents WHERE id=:i AND deleted_at IS NULL AND file_path IS NOT NULL', { replacements: { i: Number(req.params.id) || 0 }, type: 'SELECT' });
      const abs = d && require('./Api/CustomerDocumentController').resolveFile(d.file_path);
      if (!d || !fs.existsSync(abs)) return res.status(404).send('The file is no longer available.');
      res.set({ 'Content-Type': d.mime || 'application/octet-stream', 'Content-Disposition': `inline; filename="${String(d.original_name || 'document').replace(/[^\w.\-]/g, '_')}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
      return res.send(fs.readFileSync(abs));
    } catch (e) { return next(e); }
  },
  async decide(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'customers'))) abort(403);
      const b = req.body || {};
      try {
        const o = await Kyc.decide(Number(req.params.id), b.decision, b.reason);
        req.flash('ok', `Document #${o.id} ${o.status}. Customer KYC is now ${o.customer_status}.`);
      } catch (e) {
        if (!e.status) throw e;
        req.flash('error', e.message);
      }
      return back(req, res);
    } catch (e) { return next(e); }
  },
};
