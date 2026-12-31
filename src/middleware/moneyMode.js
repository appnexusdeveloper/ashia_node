'use strict';
/** Money APIs say which money they deal in ("mode": "test" | "live") so the apps can show a TEST MONEY badge. */
const PM = require('../support/PaymentMode');
const MONEY = /payment|wallet|finance|withdrawal|settlement|advance|reimbursement|earning|payout|refund|invoice|receipt|extra-charge|balance/i;
module.exports = (req, res, next) => {
  if (!MONEY.test(req.path)) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const mode = PM.mode(); const d = body.data;
      body = { ...body, mode, ...(d && typeof d === 'object' && !Array.isArray(d) && !(d instanceof Date) && d.mode === undefined ? { data: { ...d, mode } } : {}) };
    }
    return json(body);
  };
  next();
};
