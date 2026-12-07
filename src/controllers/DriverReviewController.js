'use strict';
const { abort } = require('../utils/HttpError');
const { back, expectsJson } = require('../helpers/http');
const Access = require('../support/Access');
const Reviews = require('../services/DriverReviews');
const PartnerReviews = require('../services/PartnerReviews');

module.exports = {
  async partnerDecide(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'drivers')) && !(await Access.can(req.user, 'transporters'))) abort(403);
      const b = req.body || {}; let out;
      try { out = await PartnerReviews.decide(Number(req.params.id), b.decision, b.reason, req.user); } catch (e) {
        if (!e.status) throw e;
        if (expectsJson(req)) return res.status(e.status).json({ message: e.message });
        req.flash('error', e.message); return back(req, res);
      }
      if (expectsJson(req)) return res.json({ data: out });
      req.flash('ok', out.kind.replace(/_/g, ' ') + ' #' + out.id + ' ' + out.status + '.'); return back(req, res);
    } catch (e) { return next(e); }
  },
  async payout(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'drivers')) && !(await Access.can(req.user, 'finance'))) abort(403);
      const b = req.body || {}; let out;
      try { out = await Reviews.payout(Number(req.params.id), b.to, b, req.user); } catch (e) {
        if (!e.status) throw e;
        if (expectsJson(req)) return res.status(e.status).json({ message: e.message });
        req.flash('error', e.message); return back(req, res);
      }
      if (expectsJson(req)) return res.json({ data: out });
      req.flash('ok', 'Payout ' + out.number + ' is now ' + out.status + '.'); return back(req, res);
    } catch (e) { return next(e); }
  },
  async index(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'drivers'))) abort(403);
      const rows = await Reviews.list({ kind: req.query.kind, status: req.query.status, driver: req.query.driver });
      if (expectsJson(req)) return res.json({ data: rows });
      return res.json({ data: rows });
    } catch (e) { return next(e); }
  },
  async decide(req, res, next) {
    try {
      if (!(await Access.can(req.user, 'drivers'))) abort(403);
      const b = req.body || {};
      let out;
      try { out = await Reviews.decide(Number(req.params.id), b.decision, b.reason, req.user); } catch (e) {
        if (!e.status) throw e;
        if (expectsJson(req)) return res.status(e.status).json({ message: e.message });
        req.flash('error', e.message); return back(req, res);
      }
      if (expectsJson(req)) return res.json({ data: out });
      req.flash('ok', `${out.kind.replace(/_/g, ' ')} #${out.id} ${out.status}.`); return back(req, res);
    } catch (e) { return next(e); }
  },
};
