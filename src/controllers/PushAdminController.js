'use strict';
/** Admin QA tools for push: list a customer's devices and send a test push without triggering a real booking event. */
const { sequelize } = require('../models');
const Push = require('../services/Push');

const q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const cid = (req) => parseInt((req.body && req.body.customer_id) || req.query.customer_id, 10) || null;

module.exports = {
  /** Page model for the admin screen. */
  async page() {
    const status = await Push.status();
    const devices = await q("SELECT d.id, d.platform, d.device_id, d.status, d.last_error, d.last_sent_at, d.updated_at, d.token, c.id customer_id, c.name customer, c.code FROM device_tokens d JOIN customers c ON c.id = d.customer_id ORDER BY d.updated_at DESC LIMIT 100");
    const [n] = await q("SELECT COUNT(*) n FROM device_tokens WHERE status <> 'inactive'");
    const log = await q("SELECT recipient, subject, event_type, status, error, created_at FROM message_log WHERE channel = 'Push' ORDER BY id DESC LIMIT 15").catch(() => []);
    const J = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
    const mask = (t) => (t ? `${String(t).slice(0, 10)}…${String(t).slice(-6)}` : '—');
    const pr = await q("SELECT r.id, r.ref, r.status, r.data, r.updated_at, t.id owner_id, t.name owner, t.code owner_code FROM partner_records r JOIN transporters t ON t.id = r.transporter_id WHERE r.kind = 'device' AND r.status <> 'removed' ORDER BY r.updated_at DESC LIMIT 100").catch(() => []);
    const dr = await q("SELECT r.id, r.ref, r.status, r.data, r.updated_at, d.id owner_id, d.name owner, d.code owner_code FROM driver_records r JOIN drivers d ON d.id = r.driver_id WHERE r.kind = 'device' AND r.status <> 'revoked' ORDER BY r.updated_at DESC LIMIT 100").catch(() => []);
    const partnerDevices = [...pr.map((r) => { const x = J(r.data); return { id: r.id, kind: 'partner', party: 'Transporter', owner: r.owner, owner_code: r.owner_code, owner_id: r.owner_id, platform: x.platform || null, device_id: x.device_id || null, token: mask(r.ref), status: r.status === 'active' ? 'active' : 'inactive', last_error: x.last_error || '', updated_at: r.updated_at }; }),
      ...dr.map((r) => { const x = J(r.data); return { id: r.id, kind: 'driver', party: 'Driver', owner: r.owner, owner_code: r.owner_code, owner_id: r.owner_id, platform: x.platform || null, device_id: x.device_id || r.ref || null, token: mask(x.fcm_token || x.dead_token), status: x.fcm_token && r.status !== 'inactive' ? 'active' : 'inactive', last_error: x.last_error || '', updated_at: r.updated_at }; })];
    return { status, active: Number(n.n), partnerDevices, devices: devices.map((d) => ({ ...d, token: `${d.token.slice(0, 10)}…${d.token.slice(-6)}` })), log };
  },
  /** POST /admin/push/settings {service_account: <json text>} ; empty clears the stored key. */
  async saveSettings(req, res) {
    try { res.json({ ok: true, ...(await Push.saveKey((req.body || {}).service_account)) }); } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
  },
  /** POST /admin/push/test-token {token, title?, body?}: send straight to one raw FCM token (QA of a device not yet linked to a customer). */
  async testToken(req, res) {
    const b = req.body || {}; const token = String(b.token || '').trim(); if (token.length < 8) return res.status(422).json({ message: 'Paste a device FCM token.' });
    if (!Push.fcmConfigured() && !process.env.PUSH_GATEWAY_URL) return res.status(409).json({ message: 'Push is not configured.' });
    let extra = {}; if (b.data !== undefined && b.data !== '') { try { extra = typeof b.data === 'string' ? JSON.parse(b.data) : b.data; } catch (e) { return res.status(422).json({ message: 'data must be valid JSON.' }); } if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return res.status(422).json({ message: 'data must be a JSON object.' }); }
    const opts = { ...(b.channel_id ? { channel_id: String(b.channel_id).slice(0, 60) } : {}), ...(b.sound ? { sound: String(b.sound).slice(0, 60) } : {}) };
    const ok = await Push.send({ token, platform: 'android' }, String(b.title || 'ASHIA test notification').slice(0, 120), String(b.body || 'Test push from the admin portal.').slice(0, 240), null, { type: 'test', booking_id: '', reference: 'TEST', ...extra }, Object.keys(opts).length ? opts : null);
    res.json({ sent: ok });
  },
  /** POST /admin/push/test-device {kind: 'partner'|'driver'|'customer', id, title?, body?, channel_id?, sound?, data?}: test push to one device row of the devices table. */
  async testDevice(req, res) {
    const b = req.body || {}; const { sequelize } = require('../models'); const q = (sql, r) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
    let token = null; const id = parseInt(b.id, 10) || 0;
    if (b.kind === 'customer') token = ((await q('SELECT token FROM device_tokens WHERE id = :i', { i: id }))[0] || {}).token;
    else if (b.kind === 'partner') token = ((await q("SELECT ref token FROM partner_records WHERE id = :i AND kind = 'device'", { i: id }))[0] || {}).token;
    else if (b.kind === 'driver') { const r = (await q("SELECT data FROM driver_records WHERE id = :i AND kind = 'device'", { i: id }))[0]; try { token = r ? (typeof r.data === 'string' ? JSON.parse(r.data) : r.data).fcm_token : null; } catch (e) { token = null; } }
    else return res.status(422).json({ message: 'kind must be partner, driver or customer.' });
    if (!token) return res.status(404).json({ message: 'That device has no usable token.' });
    req.body = { ...b, token }; return module.exports.testToken(req, res);
  },
  /** GET /admin/push/devices?customer_id=: registered tokens (masked), status, last error. */
  async devices(req, res) {
    const c = cid(req); if (!c) return res.status(422).json({ errors: { customer_id: ['customer_id is required.'] } });
    const rows = await q('SELECT id, platform, device_id, status, last_error, last_sent_at, updated_at, token FROM device_tokens WHERE customer_id = :c ORDER BY id DESC', { c });
    res.json({ fcm_configured: Push.fcmConfigured(), devices: rows.map((d) => ({ ...d, token: `${d.token.slice(0, 10)}…${d.token.slice(-6)}` })) });
  },
  /** POST /admin/push/test {customer_id, title?, body?, in_app?}: sends to every active device and reports the result per device. */
  async test(req, res) {
    const c = cid(req); if (!c) return res.status(422).json({ errors: { customer_id: ['customer_id is required.'] } });
    const [cu] = await q('SELECT id, name FROM customers WHERE id = :c AND deleted_at IS NULL', { c });
    if (!cu) return res.status(404).json({ message: 'Customer not found.' });
    const b = req.body || {}; const title = String(b.title || 'ASHIA test notification').slice(0, 120); const body = String(b.body || 'This is a test push sent from the admin portal.').slice(0, 240);
    if (!Push.fcmConfigured() && !process.env.PUSH_GATEWAY_URL) return res.status(409).json({ message: 'Push is not configured: set FCM_SERVICE_ACCOUNT_JSON (or FCM_SERVICE_ACCOUNT_FILE) on the server.', results: [] });
    const results = await Push.sendToCustomer(cu.id, title, body, { type: 'test', booking_id: '', reference: 'TEST' });
    if (b.in_app) await sequelize.query('INSERT INTO notifications (customer_id, type, title, body, data, created_at, updated_at) VALUES (:c,:ty,:ti,:b,:d,:t,:t)', { replacements: { c: cu.id, ty: 'test', ti: title, b: body, d: JSON.stringify({ test: true }), t: new Date() } });
    res.json({ customer: cu.name, sent: results.filter((r) => r.sent).length, total: results.length, results });
  },
};
