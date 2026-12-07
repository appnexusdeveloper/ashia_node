'use strict';
/** One place that notifies a customer: always an in-app row; plus email (existing mailer) and SMS (existing HTTP gateway) when configured.
 *  NOTIFY_EMAIL=off / NOTIFY_SMS=off disable a channel. SMS needs SMS_GATEWAY_URL; email uses MAIL_* (MAIL_MAILER=log|array only records it). Never throws. */
const { sequelize } = require('../models');

const q = (sql, r) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
async function notify(customerId, type, title, body, data) {
  if (!customerId) return;
  const t = new Date();
  try { await sequelize.query('INSERT INTO notifications (customer_id, type, title, body, data, created_at, updated_at) VALUES (:c,:ty,:ti,:b,:d,:t,:t)', { replacements: { c: customerId, ty: type, ti: String(title).slice(0, 120), b: String(body || '').slice(0, 255), d: JSON.stringify(data || {}), t } }); } catch (e) { /* in-app is best effort */ }
  try {
    const wantMail = String(process.env.NOTIFY_EMAIL || 'on').toLowerCase() !== 'off'; const wantSms = String(process.env.NOTIFY_SMS || 'on').toLowerCase() !== 'off' && !!process.env.SMS_GATEWAY_URL;
    if (!wantMail && !wantSms) return;
    const [c] = await q('SELECT c.phone, u.email FROM customers c LEFT JOIN users u ON u.id=c.user_id WHERE c.id=:i', { i: customerId }); if (!c) return;
    if (wantMail && c.email) await require('../utils/mailer').send({ to: c.email, subject: `ASHIA Logistics: ${title}`, text: `${title}\n\n${body}\n\n- ASHIA Logistics` }).catch(() => {});
    if (wantSms && c.phone) await require('./Sms').send(c.phone, `ASHIA Logistics: ${title} - ${body}`.slice(0, 300)).catch(() => {});
  } catch (e) { /* external channels are best effort */ }
}
module.exports = { notify };
