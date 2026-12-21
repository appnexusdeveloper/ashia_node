'use strict';
/** Notification events: templates with validated {{variables}}, enable/disable, duplicate protection and an email delivery log. SMTP credentials stay in .env and are never returned. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const VARS = ['name', 'booking_number', 'shipment_number', 'invoice_number', 'ticket_number', 'claim_number', 'amount', 'date', 'company'];
const SAMPLE = { name: 'Alex Demo', booking_number: 'BK-0001', shipment_number: 'SH-0001', invoice_number: 'INV-0001', ticket_number: 'TK-0001', claim_number: 'CL-0001', amount: 'XAF 100,000', date: new Date().toISOString().slice(0, 10), company: 'ASHIA Logistics' };
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const used = (tpl) => [...String(tpl).matchAll(/\{\{\s*([a-zA-Z_]+)\s*\}\}/g)].map((m) => m[1]);
const render = (tpl, vars) => String(tpl).replace(/\{\{\s*([a-zA-Z_]+)\s*\}\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : ''));
const list = () => q('SELECT * FROM notification_events ORDER BY id');
const get = async (key) => { const [e] = await q('SELECT * FROM notification_events WHERE event_key = :k', { k: key }); if (!e) throw new HttpError(404, 'Unknown notification event.'); return e; };
function validateTemplate(subject, body) {
  if (!String(subject || '').trim() || !String(body || '').trim()) throw new HttpError(422, 'Subject and body are required.');
  const bad = [...new Set([...used(subject), ...used(body)])].filter((v) => !VARS.includes(v)); if (bad.length) throw new HttpError(422, `Unknown variable(s): ${bad.map((b) => '{{' + b + '}}').join(', ')}. Allowed: ${VARS.join(', ')}.`);
}
async function save(key, b) {
  await get(key); validateTemplate(b.subject, b.body); const rec = String(b.recipients || '').trim();
  if (rec && rec.split(',').some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.trim()))) throw new HttpError(422, 'Recipients must be a comma-separated list of valid emails.');
  await run('UPDATE notification_events SET subject=:s, body=:b, recipients=:r, enabled=:e, updated_at=:n WHERE event_key=:k', { s: String(b.subject).trim().slice(0, 200), b: String(b.body), r: rec || null, e: b.enabled === true || b.enabled === 'true', n: new Date(), k: key }); return { ok: true };
}
const preview = async (key, b) => { const e = await get(key); const subject = b && b.subject ? b.subject : e.subject; const body = b && b.body ? b.body : e.body; validateTemplate(subject, body); return { subject: render(subject, SAMPLE), body: render(body, SAMPLE) }; };
const log = (key, to, subject, status, error, dedupe) => run('INSERT INTO email_log (event_key, to_email, subject, status, error, dedupe_key, created_at, updated_at) VALUES (:k,:to,:s,:st,:e,:d,:n,:n)', { k: key, to, s: String(subject).slice(0, 300), st: status, e: error ? String(error).slice(0, 1000) : null, d: dedupe || null, n: new Date() });
async function deliver(key, to, subject, body, dedupe) {
  try { await require('../utils/mailer').send({ to, subject, text: body }); await log(key, to, subject, 'Sent', null, dedupe); return { sent: true }; }
  catch (e) { await log(key, to, subject, 'Failed', e.message, dedupe); return { sent: false, error: e.message }; }
}
/** Fire an event. Returns { handled:false } when the event is disabled/unknown so callers can keep their legacy behaviour. */
async function trigger(key, { to, vars = {}, dedupeKey } = {}) {
  let e; try { [e] = await q('SELECT * FROM notification_events WHERE event_key = :k', { k: key }); } catch (x) { return { handled: false }; }
  if (!e || !e.enabled || !to) return { handled: false };
  if (dedupeKey) { const [d] = await q("SELECT id FROM email_log WHERE event_key = :k AND dedupe_key = :d AND status = 'Sent'", { k: key, d: dedupeKey }); if (d) return { handled: true, duplicate: true }; }
  const v = { company: 'ASHIA Logistics', date: new Date().toISOString().slice(0, 10), ...vars }; const subject = render(e.subject, v); const body = render(e.body, v); const out = [];
  for (const addr of [to, ...String(e.recipients || '').split(',').map((x) => x.trim()).filter(Boolean)]) out.push(await deliver(key, addr, subject, body, dedupeKey));
  return { handled: true, ...out[0] };
}
async function test(key, to) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(to || ''))) throw new HttpError(422, 'Enter a valid test email address.'); const p = await preview(key);
  const r = await deliver(key, to, '[TEST] ' + p.subject, p.body, null); return { ...r, mailer: process.env.MAIL_MAILER || 'log' };
}
/** Read-only provider status. Never includes secrets. */
function provider() { const c = require('../config').mail; const m = c.default; return { mailer: m, host: m === 'smtp' ? (process.env.MAIL_HOST || '') : '—', from: `${c.from.name} <${c.from.address}>`, configured: m !== 'smtp' || !!(process.env.MAIL_HOST && process.env.MAIL_USERNAME), password_set: !!process.env.MAIL_PASSWORD }; }
const logs = ({ status } = {}) => q(`SELECT * FROM email_log ${status ? 'WHERE status = :s' : ''} ORDER BY id DESC LIMIT 100`, { s: status });
/** Map the generic Notifier types/titles to the configured events. */
function eventFor(type, title) { const t = `${type} ${title}`.toLowerCase();
  if (/payment/.test(t) && /receiv|success|paid/.test(t)) return 'payment_received'; if (/refund/.test(t)) return 'refund_processed'; if (/claim/.test(t) && /approv/.test(t)) return 'claim_approved'; if (/invoice/.test(t)) return 'invoice_generated';
  if (/deliver/.test(t) && !/out for/.test(t)) return 'shipment_delivered'; if (/dispatch/.test(t)) return 'shipment_dispatched'; if (/booking/.test(t) && /confirm/.test(t)) return 'booking_confirmed'; if (/booking/.test(t) && /creat|received|submitted/.test(t)) return 'booking_created'; return null; }
module.exports = { VARS, list, get, save, preview, test, trigger, provider, logs, eventFor, validateTemplate };
