'use strict';
/** Containers, pallets, IoT sensors/devices, alerts, GPS & geofencing, security, documents. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./core');
const S = require('./spec');
const { bumpLocation } = require('./inventory');
const { q, one, val, run, tx, insert, update, ts, today, bad, conflict, notFound, audit } = C;

// ───────────── containers
const FLOW = { Expected: ['Arrived'], Arrived: ['In Yard'], 'In Yard': ['Loaded', 'Unloaded', 'Ready for Dispatch'], Loaded: ['Unloaded', 'Ready for Dispatch'], Unloaded: ['Loaded', 'Ready for Dispatch'], 'Ready for Dispatch': ['Dispatched'], Dispatched: ['Released'], Released: [] };
C.hooks.wms_containers = {
  async before(data, cur) {
    if (data.status && (!cur || data.status !== cur.status)) { if (cur) throw bad('Use the status action to move a container.'); data.status = 'Expected'; }
    if (data.container_no) { data.container_no = String(data.container_no).toUpperCase().replace(/\s/g, ''); if (!/^[A-Z]{4}\d{6,7}$/.test(data.container_no)) throw bad('Container number must look like ABCD1234567 (4 letters + 6–7 digits).', { container_no: 'Invalid format.' }); }
    return data;
  },
  async after(id) { await insert('wms_container_moves', { container_id: id, event: 'Registered', to_status: 'Expected' }); },
};
async function setContainerStatus(id, to, user, t, extra = {}, auto = false) {
  const go = async (tt) => {
    const c = await one('SELECT * FROM wms_containers WHERE id=:i AND deleted_at IS NULL', { i: id }, tt);
    if (!c) throw notFound();
    if (!(FLOW[c.status] || []).includes(to)) { if (auto && c.status === to) return c; throw conflict(`Container cannot move from ${c.status} to ${to}.`); }
    const patch = { status: to }; const wid = extra.warehouse_id || c.warehouse_id;
    if (['Arrived', 'In Yard'].includes(to) && !wid) throw bad('Assign a warehouse first.', { warehouse_id: 'Required.' });
    if (extra.warehouse_id) patch.warehouse_id = extra.warehouse_id;
    if (to === 'Arrived') patch.arrival_date = ts();
    if (to === 'In Yard') {
      const loc = extra.yard_location_id || c.yard_location_id; if (!loc) throw bad('Assign a yard location.', { yard_location_id: 'Required.' });
      await bumpLocation(loc, 1, tt); patch.yard_location_id = loc;
    }
    if (to === 'Loaded') patch.loaded = 1; if (to === 'Unloaded') patch.loaded = 0;
    if (to === 'Dispatched') { patch.departure_date = ts(); if (c.yard_location_id) await bumpLocation(c.yard_location_id, -1, tt); patch.storage_charges = await containerCharge({ ...c, departure_date: ts() }, tt); }
    if (to === 'Released') { if (!c.release_authorised) throw conflict('Container release has not been authorised.'); }
    await update('wms_containers', id, patch, tt);
    await insert('wms_container_moves', { container_id: id, event: to, from_status: c.status, to_status: to, location_id: patch.yard_location_id || c.yard_location_id, note: extra.note, user_id: user?.id }, tt);
    await audit(user, 'container_status', 'wms_containers', id, { from: c.status, to });
    return { ...c, ...patch };
  };
  return t ? go(t) : tx(go);
}
async function containerCharge(c, t) {
  if (!c.arrival_date) return 0;
  const end = c.departure_date ? new Date(c.departure_date.replace(' ', 'T') + 'Z') : new Date();
  const days = Math.max(1, Math.ceil((end - new Date(String(c.arrival_date).replace(' ', 'T') + 'Z')) / 864e5));
  const rule = await one(`SELECT rate, min_charge FROM wms_pricing WHERE basis='container_day' AND CAST(active AS INTEGER)=1 AND deleted_at IS NULL AND (customer_id=:c OR customer_id IS NULL) AND (warehouse_id=:w OR warehouse_id IS NULL) ORDER BY customer_id IS NULL, warehouse_id IS NULL LIMIT 1`, { c: c.customer_id, w: c.warehouse_id }, t);
  return rule ? Math.max(Number(rule.min_charge) || 0, days * Number(rule.rate)) : 0;
}
async function containerDetail(id, scope = {}) {
  const c = await C.get('wms_containers', id, scope);
  c.moves = await q('SELECT * FROM wms_container_moves WHERE container_id=:i ORDER BY id DESC', { i: id });
  c.accrued_charges = c.status === 'Released' || c.status === 'Dispatched' ? Number(c.storage_charges) : await containerCharge(c);
  c.next_statuses = FLOW[c.status] || [];
  return c;
}
async function authoriseRelease(id, user) {
  await C.need(user, 'containers', 'w');
  const c = await C.get('wms_containers', id); if (c.status !== 'Dispatched') throw conflict('Only dispatched containers can be authorised for release.');
  await update('wms_containers', id, { release_authorised: 1, released_by: user.id }); await audit(user, 'container_release_auth', 'wms_containers', id, {});
  return containerDetail(id);
}

// ───────────── pallets
C.hooks.wms_pallets = {
  async before(data, cur) {
    if (data.warehouse_id) await require('./inventory').activeWarehouse(data.warehouse_id);
    if (!cur && !data.pallet_code) data.pallet_code = 'PAL-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    if (!cur) data.barcode = data.barcode || data.pallet_code;
    if (data.status && !['Empty', 'Loaded', 'In Storage', 'Dispatched'].includes(data.status)) throw bad('Invalid pallet status.', { status: 'Invalid.' });
    return data;
  },
};
async function palletDetail(id, scope = {}) {
  const p = await C.get('wms_pallets', id, scope);
  p.items = await q('SELECT i.*, pr.sku, pr.name FROM wms_pallet_items i JOIN wms_products pr ON pr.id=i.product_id WHERE i.pallet_id=:i AND i.deleted_at IS NULL', { i: id });
  p.history = await q("SELECT * FROM wms_movements WHERE ref_type='pallet' AND ref_no=:c ORDER BY id DESC", { c: p.pallet_code });
  return p;
}
async function addPalletItem(id, body, user) {
  await C.need(user, 'pallets', 'w');
  return tx(async (t) => {
    const p = await one('SELECT * FROM wms_pallets WHERE id=:i AND deleted_at IS NULL', { i: id }, t); if (!p) throw notFound();
    const d = C.coerce(S.T.wms_pallet_items, { ...body, pallet_id: id }); if (d.quantity < 1) throw bad('Quantity must be at least 1.', { quantity: 'Invalid.' });
    if (d.stock_id) {
      const s = await one('SELECT * FROM wms_stock WHERE id=:i AND deleted_at IS NULL', { i: d.stock_id }, t);
      if (!s || s.warehouse_id !== p.warehouse_id || s.product_id !== d.product_id) throw bad('Stock row must be the same product in the pallet\'s warehouse.', { stock_id: 'Invalid.' });
      const used = Number(await val('SELECT COALESCE(SUM(quantity),0) FROM wms_pallet_items WHERE stock_id=:s AND deleted_at IS NULL', { s: s.id }, t));
      if (used + d.quantity > s.quantity) throw conflict('Not enough un-palletised stock in that row.');
      d.batch_no = d.batch_no || s.batch_no; await update('wms_stock', s.id, { pallet_id: id }, t);
    }
    await insert('wms_pallet_items', d, t);
    await update('wms_pallets', id, { status: p.status === 'Empty' ? 'Loaded' : p.status, batch_no: p.batch_no || d.batch_no }, t);
    await audit(user, 'pallet_add', 'wms_pallets', id, d); return id;
  }).then((i) => palletDetail(i));
}
async function movePallet(id, location_id, user) {
  await C.need(user, 'pallets', 'w');
  return tx(async (t) => {
    const p = await one('SELECT * FROM wms_pallets WHERE id=:i AND deleted_at IS NULL', { i: id }, t); if (!p) throw notFound();
    const l = await one("SELECT * FROM wms_locations WHERE id=:i AND deleted_at IS NULL AND status='Active'", { i: location_id }, t);
    if (!l || l.warehouse_id !== p.warehouse_id) throw bad('Location must be in the same warehouse.', { location_id: 'Invalid.' });
    await bumpLocation(location_id, 0, t);
    const used = Number(await val('SELECT COUNT(*) FROM wms_pallets WHERE location_id=:l AND deleted_at IS NULL AND id != :p', { l: location_id, p: id }, t));
    if (used >= Math.max(1, l.capacity)) throw conflict('That location has no free pallet position.');
    await update('wms_pallets', id, { location_id, status: 'In Storage' }, t);
    await insert('wms_movements', { warehouse_id: p.warehouse_id, customer_id: p.customer_id, type: 'relocate', quantity: 0, from_location: p.location_id, to_location: location_id, ref_type: 'pallet', ref_no: p.pallet_code, user_id: user.id }, t);
    return id;
  }).then((i) => palletDetail(i));
}

// ───────────── alerts / incidents
async function raise(t, { warehouse_id, kind, severity = 'warning', ref_type, ref_id, message }) {
  const dup = await val("SELECT id FROM wms_alerts WHERE kind=:k AND ref_type=:rt AND ref_id=:ri AND status='Open' AND deleted_at IS NULL", { k: kind, rt: ref_type || null, ri: ref_id || null }, t);
  if (dup) return dup;
  return insert('wms_alerts', { warehouse_id, kind, severity, ref_type, ref_id, message }, t);
}
async function ackAlert(id, user, note) {
  await C.need(user, 'monitoring', 'w');
  const a = await C.get('wms_alerts', id); if (a.status !== 'Open') throw conflict('Alert is already ' + a.status + '.');
  await update('wms_alerts', id, { status: 'Acknowledged', acknowledged_by: user.id, acknowledged_at: ts() }); await audit(user, 'ack_alert', 'wms_alerts', id, { note });
  return C.get('wms_alerts', id);
}
async function incidentFromAlert(id, body, user) {
  await C.need(user, 'security', 'w');
  const a = await C.get('wms_alerts', id);
  const iid = await insert('wms_incidents', { warehouse_id: a.warehouse_id || body.warehouse_id, title: body.title || a.message.slice(0, 120), category: a.kind, severity: a.severity === 'critical' ? 'high' : 'medium', description: body.description || a.message, reported_by: user.id, alert_id: id });
  await update('wms_alerts', id, { incident_id: iid, status: a.status === 'Open' ? 'Acknowledged' : a.status, acknowledged_by: user.id, acknowledged_at: ts() });
  return C.get('wms_incidents', iid);
}

// ───────────── sensors (real device readings only; manual entries are flagged source=manual)
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
/** A temperature breach puts the affected lots (sensor location and below; whole site for cold stores) On Hold for quality disposition. */
async function holdAffected(t, s, temp) {
  const w = await one('SELECT wtype FROM warehouses WHERE id=:i', { i: s.warehouse_id }, t);
  if (!s.location_id && w?.wtype !== 'cold') return;
  const loc = s.location_id ? await one('SELECT path FROM wms_locations WHERE id=:i', { i: s.location_id }, t) : null;
  if (s.location_id && !loc) return;
  await run(`UPDATE wms_stock SET status='On Hold', hold_reason=:h, updated_at=:n WHERE warehouse_id=:w AND deleted_at IS NULL AND quantity > 0 AND status IN ('Available','Reserved')
    ${loc ? 'AND location_id IN (SELECT id FROM wms_locations WHERE path LIKE :p)' : ''}`, { h: `temperature ${temp}°C (${s.sensor_code})`, n: ts(), w: s.warehouse_id, p: loc && loc.path + '%' }, t);
}
async function evalSensor(t, s, temp, hum) {
  const wid = s.warehouse_id;
  if (temp != null && s.temp_max != null && temp > s.temp_max) await raise(t, { warehouse_id: wid, kind: 'temperature_high', severity: 'critical', ref_type: 'sensor', ref_id: s.id, message: `${s.sensor_code}: ${temp}°C above max ${s.temp_max}°C` });
  if (temp != null && s.temp_min != null && temp < s.temp_min) await raise(t, { warehouse_id: wid, kind: 'temperature_low', severity: 'critical', ref_type: 'sensor', ref_id: s.id, message: `${s.sensor_code}: ${temp}°C below min ${s.temp_min}°C` });
  const breach = temp != null && ((s.temp_max != null && temp > s.temp_max) || (s.temp_min != null && temp < s.temp_min));
  if (breach) await holdAffected(t, s, temp);
  if (hum != null && ((s.hum_max != null && hum > s.hum_max) || (s.hum_min != null && hum < s.hum_min))) await raise(t, { warehouse_id: wid, kind: 'humidity', severity: 'warning', ref_type: 'sensor', ref_id: s.id, message: `${s.sensor_code}: humidity ${hum}% out of range` });
}
async function recordReading(sensorId, { temperature, humidity, recorded_at }, source, user) {
  const tNum = temperature == null || temperature === '' ? null : Number(temperature); const hNum = humidity == null || humidity === '' ? null : Number(humidity);
  if ((tNum != null && !Number.isFinite(tNum)) || (hNum != null && !Number.isFinite(hNum)) || (tNum == null && hNum == null)) throw bad('Temperature or humidity is required.', { temperature: 'Required.' });
  const when = recorded_at ? ts(new Date(recorded_at)) : ts();
  return tx(async (t) => {
    const s = await one('SELECT * FROM wms_sensors WHERE id=:i AND deleted_at IS NULL', { i: sensorId }, t); if (!s) throw notFound('Sensor not found.');
    await insert('wms_readings', { sensor_id: s.id, temperature: tNum, humidity: hNum, source, recorded_at: when }, t);
    const upd = { current_temp: tNum ?? s.current_temp, humidity: hNum ?? s.humidity };
    if (source === 'device') { upd.last_seen_at = when; upd.status = 'Online'; if (s.device_id) await run("UPDATE wms_devices SET last_seen_at=:w, connectivity='Online', health='OK', updated_at=:n WHERE id=:i", { w: when, n: ts(), i: s.device_id }, t); }
    else upd.status = s.status === 'Online' ? 'Online' : 'Manual Entry';   // never pretend manual data is live
    await update('wms_sensors', s.id, upd, t);
    await evalSensor(t, s, tNum, hNum);
    if (user) await audit(user, 'manual_reading', 'wms_sensors', s.id, { tNum, hNum });
    return s.id;
  });
}
async function checkOffline() {
  const rows = await q("SELECT * FROM wms_sensors WHERE deleted_at IS NULL AND status = 'Online'");
  let n = 0;
  for (const s of rows) {
    const age = (Date.now() - new Date(String(s.last_seen_at).replace(' ', 'T') + 'Z')) / 60000;
    if (age > (s.offline_after_min || 30)) { n++; await update('wms_sensors', s.id, { status: 'Offline' }); await raise(null, { warehouse_id: s.warehouse_id, kind: 'sensor_offline', severity: 'warning', ref_type: 'sensor', ref_id: s.id, message: `${s.sensor_code} has not reported for ${Math.round(age)} min` }); }
  }
  return { marked_offline: n };
}
async function sensorDetail(id, hours = 24) {
  const s = await C.get('wms_sensors', id);
  s.readings = await q('SELECT temperature, humidity, source, recorded_at FROM wms_readings WHERE sensor_id=:i AND recorded_at >= :f ORDER BY recorded_at', { i: id, f: ts(new Date(Date.now() - hours * 3600e3)) });
  s.integration_note = s.status === 'Awaiting Integration' ? 'No device data received yet — connect a device/provider.' : s.status === 'Manual Entry' ? 'Readings entered manually; not live.' : null;
  return s;
}

// ───────────── devices
C.hooks.wms_devices = {
  async before(data) { delete data.token_hash; if (data.connectivity && !['Awaiting Integration', 'Simulated', 'Disconnected'].includes(data.connectivity)) data.connectivity = 'Awaiting Integration'; return data; },
};
const DEVICE_TYPES = ['Temperature Sensor', 'Humidity Sensor', 'GPS Device', 'RFID Scanner', 'Barcode Scanner', 'QR Scanner', 'Smart Scale', 'Conveyor', 'Automated Equipment', 'Smart Lock', 'CCTV'];
async function registerDevice(body, user) {
  await C.need(user, 'devices', 'w');
  if (body.dtype && !DEVICE_TYPES.includes(body.dtype)) throw bad('Unknown device type.', { dtype: 'Invalid. Use: ' + DEVICE_TYPES.join(', ') });
  const token = 'wd_' + crypto.randomBytes(24).toString('hex');
  const d = await C.create('wms_devices', { ...body, connectivity: undefined }, user);
  await update('wms_devices', d.id, { token_hash: sha(token) });
  await insert('wms_device_logs', { device_id: d.id, message: 'Device registered (awaiting integration)' });
  return { ...(await C.get('wms_devices', d.id)), token_hash: undefined, device_token: token, note: 'Store this token now; it is shown once. Send it as X-Device-Token.' };
}
async function revokeDevice(id, user) {
  await C.need(user, 'devices', 'w'); await C.get('wms_devices', id);
  await update('wms_devices', id, { token_hash: null, connectivity: 'Disconnected' }); await audit(user, 'revoke_device', 'wms_devices', id, {});
  return C.get('wms_devices', id);
}
async function rotateToken(id, user) {
  await C.need(user, 'devices', 'w'); await C.get('wms_devices', id);
  const token = 'wd_' + crypto.randomBytes(24).toString('hex'); await update('wms_devices', id, { token_hash: sha(token), connectivity: 'Awaiting Integration' }); await audit(user, 'rotate_token', 'wms_devices', id, {});
  return { id, device_token: token };
}
/** Webhook/REST ingestion auth: per-device token or the global WMS_INGEST_TOKEN env secret. */
async function authDevice(tokenHeader, deviceCode) {
  if (!tokenHeader) throw new C.WmsError(401, 'Missing X-Device-Token.');
  const dev = deviceCode ? await one('SELECT * FROM wms_devices WHERE device_code=:c AND deleted_at IS NULL', { c: deviceCode }) : null;
  const g = process.env.WMS_INGEST_TOKEN;
  const okGlobal = g && tokenHeader.length === g.length && crypto.timingSafeEqual(Buffer.from(tokenHeader), Buffer.from(g));
  if (dev && dev.connectivity === 'Disconnected') throw new C.WmsError(401, 'This device has been revoked.');
  if (dev && dev.token_hash && dev.token_hash === sha(tokenHeader)) return dev;
  if (okGlobal) { if (!dev) throw notFound('Unknown device_code.'); return dev; }
  throw new C.WmsError(401, 'Invalid device token.');
}
async function ingest(kind, tokenHeader, body) {
  const dev = await authDevice(tokenHeader, body.device_code);
  // a buffered/resent event keeps its original event_id and is processed once
  const eventKey = body.event_id ? sha(`event|${dev.id}|${body.event_id}`) : null;
  if (eventKey) {
    try { await run('INSERT INTO wms_idempotency (skey, code, created_at, updated_at) VALUES (:k,202,:n,:n)', { k: eventKey, n: ts() }); }
    catch (e) { if (await one('SELECT id FROM wms_idempotency WHERE skey=:k', { k: eventKey })) return { accepted: true, duplicate: true }; throw e; }
  }
  await run("UPDATE wms_devices SET last_seen_at=:n, connectivity='Online', health='OK', updated_at=:n WHERE id=:i", { n: ts(), i: dev.id });
  await insert('wms_device_logs', { device_id: dev.id, level: 'info', message: `${kind} payload received`, payload: JSON.stringify(body).slice(0, 2000) });
  if (kind === 'sensor') {
    const s = await one('SELECT id FROM wms_sensors WHERE (device_id=:d OR sensor_code=:c) AND deleted_at IS NULL', { d: dev.id, c: body.sensor_code || dev.device_code });
    if (!s) throw notFound('No sensor is linked to this device.');
    await recordReading(s.id, body, 'device'); return { accepted: true, sensor_id: s.id };
  }
  if (kind === 'gps') { return { accepted: true, ...(await recordPosition(body.asset_type || 'equipment', body.asset_id, body, 'device')) }; }
  throw bad('Unknown ingest kind.');
}

// ───────────── GPS + geofences
const hav = (a, b, c, d) => { const R = 6371000; const r = (x) => x * Math.PI / 180; const x = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const ASSET = { container: 'wms_containers', equipment: 'wms_equipment', vehicle: 'wms_equipment' };
async function recordPosition(type, assetId, body, source) {
  const lat = Number(body.lat); const lng = Number(body.lng);
  if (!ASSET[type]) throw bad('asset_type must be container, vehicle or equipment.', { asset_type: 'Invalid.' });
  if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) throw bad('Invalid coordinates.', { lat: 'Invalid.' });
  return tx(async (t) => {
    const a = await one(`SELECT * FROM ${ASSET[type]} WHERE id=:i AND deleted_at IS NULL`, { i: assetId }, t); if (!a) throw notFound('Asset not found.');
    const fences = await q('SELECT * FROM wms_geofences WHERE CAST(active AS INTEGER)=1 AND deleted_at IS NULL AND (warehouse_id=:w OR warehouse_id IS NULL)', { w: a.warehouse_id || 0 }, t);
    const inside = fences.some((f) => hav(lat, lng, f.lat, f.lng) <= f.radius_m) ? 1 : 0;
    const prev = await one('SELECT inside_fence FROM wms_positions WHERE asset_type=:t AND asset_id=:i ORDER BY id DESC LIMIT 1', { t: type, i: assetId }, t);
    const when = body.recorded_at ? ts(new Date(body.recorded_at)) : ts();
    await insert('wms_positions', { asset_type: type, asset_id: assetId, lat, lng, source, recorded_at: when, inside_fence: fences.length ? inside : null }, t);
    await update(ASSET[type], assetId, { lat, lng, last_tracked_at: when }, t);
    if (fences.length && prev && prev.inside_fence !== null && prev.inside_fence !== inside) await insert('wms_alerts', { warehouse_id: a.warehouse_id, kind: inside ? 'geofence_entry' : 'geofence_exit', severity: 'info', ref_type: type, ref_id: assetId, message: `${type} ${a.container_no || a.code} ${inside ? 'entered' : 'left'} geofence` }, t);
    return { inside_fence: fences.length ? !!inside : null };
  });
}
async function trackingOverview() {
  const containers = await q('SELECT id, container_no label, lat, lng, last_tracked_at, status FROM wms_containers WHERE deleted_at IS NULL');
  const equipment = await q('SELECT id, name label, etype, lat, lng, last_tracked_at, status FROM wms_equipment WHERE deleted_at IS NULL');
  const f = (a) => a.map((x) => ({ ...x, tracking: x.last_tracked_at ? 'Live data received' : 'No device connected' }));
  return { containers: f(containers), equipment: f(equipment), note: 'Live tracking requires a connected GPS provider/device posting to /ingest/gps.' };
}

// ───────────── security
C.hooks.wms_access_logs = {
  async before(data, cur, user) {
    if (data.direction && !['in', 'out'].includes(data.direction)) throw bad('Direction must be in or out.', { direction: 'Invalid.' });
    data.user_id = user?.id; return data;
  },
  async after(id, data) {
    if (data.authorised === 0) await insert('wms_alerts', { warehouse_id: data.warehouse_id, kind: 'unauthorized_access', severity: 'critical', ref_type: 'access_log', ref_id: id, message: `Unauthorised ${data.direction} attempt: ${data.person || data.vehicle_no || 'unknown'}` });
  },
};
async function visitorAction(id, action, user) {
  await C.need(user, 'security', 'w');
  const v = await C.get('wms_visitors', id);
  if (action === 'check_in') { if (v.status === 'Checked In') throw conflict('Already checked in.'); await update('wms_visitors', id, { status: 'Checked In', check_in: ts(), badge_no: v.badge_no || 'V-' + String(id).padStart(4, '0') }); await insert('wms_access_logs', { warehouse_id: v.warehouse_id, person: v.name, direction: 'in', purpose: 'Visitor: ' + (v.purpose || ''), ref_type: 'visitor', ref_id: id, user_id: user.id }); }
  else if (action === 'check_out') { if (v.status !== 'Checked In') throw conflict('Visitor is not checked in.'); await update('wms_visitors', id, { status: 'Checked Out', check_out: ts() }); await insert('wms_access_logs', { warehouse_id: v.warehouse_id, person: v.name, direction: 'out', ref_type: 'visitor', ref_id: id, user_id: user.id }); }
  else throw bad('Unknown action.');
  return C.get('wms_visitors', id);
}
/** Staff access attempt into a restricted area: denied (and alerted) unless the role is allowed. */
async function restrictedAccess(areaId, user) {
  const a = await C.get('wms_restricted_areas', areaId);
  const allowed = (a.allowed_roles || '').split(',').map((x) => x.trim()).filter(Boolean);
  const ok = user.role === 'super_admin' || allowed.includes(user.role);
  await insert('wms_access_logs', { warehouse_id: a.warehouse_id, person: user.name || user.email, direction: 'in', purpose: 'Restricted area: ' + a.name, authorised: ok ? 1 : 0, user_id: user.id }).then(async (lid) => { if (!ok) await insert('wms_alerts', { warehouse_id: a.warehouse_id, kind: 'unauthorized_access', severity: 'critical', ref_type: 'access_log', ref_id: lid, message: `${user.name || user.email} denied entry to ${a.name}` }); });
  if (!ok) throw new C.WmsError(403, 'Access to this restricted area is not permitted for your role.');
  return { granted: true };
}

// ───────────── documents (private storage, never public)
const DOC_ROOT = () => path.join(require('../../config').paths.storage, 'app', 'private', 'wms');
const OK_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/csv', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
async function uploadDocument(file, body, user) {
  await C.need(user, 'warehouse', 'w');
  if (!file) throw bad('A file is required.', { file: 'Required.' });
  if (!OK_MIME.has(file.mimetype)) throw bad('Unsupported file type (PDF, images, Office/CSV only).', { file: 'Invalid type.' });
  const head = file.buffer.subarray(0, 4).toString('latin1');
  if (file.mimetype === 'application/pdf' && !head.startsWith('%PDF')) throw bad('File content is not a valid PDF.', { file: 'Invalid.' });
  const ext = path.extname(file.originalname).replace(/[^.\w]/g, '').slice(0, 8);
  const rel = `${today()}/${crypto.randomBytes(12).toString('hex')}${ext}`; const full = path.join(DOC_ROOT(), rel);
  fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, file.buffer);
  const d = await C.create('wms_documents', { ...body, title: body.title || file.originalname, file_path: rel, mime: file.mimetype, size: file.size, uploaded_by: user.id }, user);
  return d;
}
const IMG = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
async function uploadProductImage(productId, file, user) {
  await C.need(user, 'inventory', 'w'); const p = await C.get('wms_products', productId);
  if (!file) throw bad('An image file is required.', { file: 'Required.' });
  const ext = IMG[file.mimetype]; if (!ext) throw bad('Images must be PNG, JPEG or WebP.', { file: 'Invalid type.' });
  const b = file.buffer; const magic = (file.mimetype === 'image/png' && b.subarray(0, 4).toString('hex') === '89504e47') || (file.mimetype === 'image/jpeg' && b[0] === 0xff && b[1] === 0xd8) || (file.mimetype === 'image/webp' && b.subarray(0, 4).toString('latin1') === 'RIFF');
  if (!magic) throw bad('File content does not match its type.', { file: 'Invalid.' });
  if (file.size > 5 * 1024 * 1024) throw bad('Image must be 5 MB or smaller.', { file: 'Too large.' });
  const rel = 'products/' + crypto.randomBytes(12).toString('hex') + ext; const full = path.join(DOC_ROOT(), rel);
  fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, b);
  await C.update('wms_products', productId, { image_url: 'file:' + rel }); await C.audit(user, 'product_image', 'wms_products', productId, { rel });
  return C.get('wms_products', p.id);
}
function readProductImage(p) {
  if (!p.image_url || !p.image_url.startsWith('file:')) return null;
  const full = path.resolve(DOC_ROOT(), p.image_url.slice(5)); if (!full.startsWith(path.resolve(DOC_ROOT())) || !fs.existsSync(full)) return null;
  return { full, mime: { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(full)] || 'application/octet-stream' };
}
function readDocument(doc) {
  if (!doc.file_path) return null;
  const full = path.resolve(DOC_ROOT(), doc.file_path); if (!full.startsWith(path.resolve(DOC_ROOT()))) return null;
  return fs.existsSync(full) ? { full, name: doc.title, mime: doc.mime || 'application/octet-stream' } : null;
}

// device-owned fields can never be typed in; readings/positions only arrive through the ingest/manual-reading endpoints
C.hooks.wms_sensors = { async before(data, cur) { for (const k of ['current_temp', 'humidity', 'last_seen_at', 'status']) delete data[k]; if (!cur) data.status = 'Awaiting Integration'; return data; } };
for (const n of ['wms_readings', 'wms_positions', 'wms_movements', 'wms_audit', 'wms_allocations', 'wms_reservations', 'wms_container_moves', 'wms_device_logs']) C.tbl(n).noCreate = true;
C.hooks.wms_invoices = { before() { throw bad('Invoices are generated from billing.'); } }; C.tbl('wms_invoices').noCreate = true; C.tbl('wms_invoice_items').noCreate = true;

module.exports = { revokeDevice, setContainerStatus, containerDetail, authoriseRelease, containerCharge, palletDetail, addPalletItem, movePallet, ackAlert, incidentFromAlert, recordReading, checkOffline, sensorDetail, registerDevice, rotateToken, ingest, recordPosition, trackingOverview, visitorAction, restrictedAccess, uploadDocument, uploadProductImage, readProductImage, readDocument, raise, DEVICE_TYPES };
