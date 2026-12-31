'use strict';
/** Wallet endpoints: customer (/customer/wallet*) and transporter partner (/partner/wallet*). */
const { ok } = require('../../utils/apiResponse');
const { ApiError } = require('../../utils/apiResponse');
const W = require('../../services/Wallets');

const asApi = (e) => (e && e.status ? new ApiError(e.status, e.message, e.errors || {}) : e);
const guard = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { throw asApi(e); } };
const customerId = async (req) => (await require('./CustomerAppController').customerOf(req.apiUser)).id;
const partnerId = async (req) => (await require('./PartnerAppController').partnerOf(req)).id;
const driverId = async (req) => (await require('./DriverAppController').driverOf(req)).id;
const actor = (req) => ({ id: req.apiUser.id, name: req.apiUser.name, role: 'owner' });

const make = (type, idOf) => ({
  show: guard(async (req, res) => ok(res, W.view(await W.get(type, await idOf(req))))),
  transactions: guard(async (req, res) => ok(res, await W.transactions(type, await idOf(req), { page: req.query.page, per: req.query.per_page }))),
  topup: guard(async (req, res) => { const r = await W.testTopup(type, await idOf(req), req.body || {}, actor(req)); ok(res, r, 'Test top-up added.', 201); }),
});
module.exports = { customer: make('customer', customerId), partner: make('partner', partnerId), driver: make('driver', driverId) };
