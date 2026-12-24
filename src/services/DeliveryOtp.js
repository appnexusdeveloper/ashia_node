'use strict';
/**
 * The delivery OTP: the receiver proves the hand-over by giving the driver a code.
 * How the receiver gets it: an SMS to the receiver's phone (needs SMS_GATEWAY_URL; every attempt is written to message_log, channel SMS),
 * plus an in-app notice to the customer that the code was sent (the notice never contains the code).
 * Customer app, Driver app and the Admin trip panel all read the same status from describe().
 */
const { sequelize } = require('../models');

const q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (e) { return {}; } };
const mask = (p) => { const d = String(p || '').replace(/[^0-9+]/g, ''); return d.length < 5 ? (d ? '••••' : null) : `${d.slice(0, d.startsWith('+') ? 3 : 0)}${'•'.repeat(Math.max(2, d.length - (d.startsWith('+') ? 3 : 0) - 3))}${d.slice(-3)}`; };

/** Send the code to the receiver. Returns what happened (never throws): { channel, sent_to, sms_status: sent | failed | not_configured, sent_at, message }. */
async function send({ code, phone, ref, customerId, bookingId, shipmentId }) {
  const out = { channel: 'sms', sent_to: mask(phone), sent_at: new Date().toISOString(), expires_in_minutes: 10, sms_status: 'not_configured' };
  try {
    const Sms = require('./Sms'); const ok = await Sms.send(phone, `Your ASHIA delivery code for ${ref || 'your shipment'} is ${code}. Give it to the driver only when you have received your goods. Valid for 10 minutes.`);
    out.sms_status = process.env.SMS_GATEWAY_URL ? (ok ? 'sent' : 'failed') : 'not_configured';
  } catch (e) { out.sms_status = 'failed'; }
  out.message = out.sms_status === 'sent' ? `The code was sent by SMS to ${out.sent_to}.` : out.sms_status === 'failed' ? `The SMS to ${out.sent_to} could not be delivered. Ask the receiver to check their phone number, then send the code again.` : `The code was generated but no SMS gateway is configured, so it was NOT delivered to ${out.sent_to}.`;
  if (customerId) { try { await require('./Notifier').notify(customerId, 'delivery_otp', 'Delivery code sent to the receiver', `${ref || 'Your shipment'}: a delivery code ${out.sms_status === 'sent' ? 'was sent by SMS' : 'was requested'} for ${out.sent_to}. The receiver must give it to the driver when the goods are handed over.`, { booking_id: bookingId || null, shipment_id: shipmentId || null, type: 'delivery_otp', status: out.sms_status, sent_to: out.sent_to }); } catch (e) { /* the notice is best effort */ } }
  return out;
}

/** The latest delivery-code state of a dispatch: { status: not_sent | sent | verified, channel, sent_to, sms_status, sent_at, verified_at, message, test_hint }. */
async function describe(dispatchId) {
  const none = { status: 'not_sent', channel: null, sent_to: null, sms_status: null, sent_at: null, verified_at: null, message: 'The delivery code is requested by the driver when the vehicle reaches the delivery point.' };
  try {
    if (!dispatchId) return none;
    const rows = await q("SELECT status, data, created_at, updated_at FROM driver_records WHERE dispatch_id = :d AND kind = 'delivery_otp' ORDER BY id DESC", { d: dispatchId }); if (!rows.length) return none;
    const ver = rows.find((r) => r.status === 'verified'); const r = ver || rows[0]; const x = J(r.data);
    const base = { status: ver ? 'verified' : 'sent', channel: x.channel || 'sms', sent_to: x.sent_to || mask(x.phone), sms_status: x.sms_status || null, sent_at: x.sent_at || r.created_at, verified_at: ver ? ver.updated_at : null, attempts_sent: rows.length };
    base.message = ver ? 'The receiver gave the correct code to the driver.' : x.sms_status === 'sent' ? `Code sent by SMS to ${base.sent_to}. Waiting for the receiver to give it to the driver.` : x.sms_status === 'failed' ? `The SMS to ${base.sent_to} failed. The driver can send the code again.` : `Code generated for ${base.sent_to} but not delivered: no SMS gateway is configured.`;
    try { const S = require('../support/StaticOtp'); if (S.enabled()) base.test_hint = `Dev server: OTP_STATIC is on, so the code is always ${S.CODE}. The real code is also printed in the server log ("[otp] delivery code ...") and returned as debug_otp by the driver API.`; } catch (e) { /* not a dev server */ }
    return base;
  } catch (e) { return none; }
}

module.exports = { send, describe, mask };
