'use strict';
/** Admin depot directory and reports (item 143): every transporter's depots, verify / disable with a note, time-at-depot and route-deviation reports. */
const { sequelize } = require('../models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const STATUSES = ['Unverified', 'Verified', 'Disabled'];

async function list(qs) {
  const w = ['d.deleted_at IS NULL']; const rep = {};
  if (qs.transporter_id && /^\d+$/.test(String(qs.transporter_id))) { w.push('d.transporter_id = :t'); rep.t = qs.transporter_id; }
  if (qs.status && STATUSES.includes(qs.status)) { w.push('d.admin_status = :s'); rep.s = qs.status; }
  if (qs.type) { w.push('d.type = :ty'); rep.ty = String(qs.type); }
  if (qs.q) { w.push('(LOWER(d.name) LIKE :q OR LOWER(d.address) LIKE :q)'); rep.q = `%${String(qs.q).toLowerCase()}%`; }
  const sel = (adm) => `SELECT d.id, d.transporter_id, t.name AS transporter_name, d.name, d.type, d.address, d.lat, d.lng, d.radius_m, ${adm ? 'd.admin_status, d.admin_note, d.admin_by, d.admin_at' : "'Unverified' AS admin_status, NULL AS admin_note, NULL AS admin_by, NULL AS admin_at"}, d.created_at,
    (SELECT COUNT(*) FROM geofence_events e WHERE e.depot_id = d.id AND e.event = 'enter') AS visits
    FROM partner_depots d LEFT JOIN transporters t ON t.id = d.transporter_id WHERE ${w.join(' AND ')} ORDER BY t.name, d.name LIMIT 1000`;
  try { return await q(sel(true), rep); } catch (e) {   // the admin_status migration has not run yet: still list the depots (run `npm run migrate`)
    if (!/admin_status/.test(String(e.message))) throw e; delete rep.s; return q(sel(false).replace(/ AND d\.admin_status = :s/, ''), rep);
  }
}
async function setStatus(id, body, user) {
  const status = String((body && body.status) || ''); if (!STATUSES.includes(status)) throw err(422, 'Choose Unverified, Verified or Disabled.', { status: ['Invalid.'] });
  const note = String((body && body.note) || '').trim().slice(0, 255); if (status === 'Disabled' && note.length < 3) throw err(422, 'Give a reason for disabling the depot.', { note: ['Required.'] });
  const [d] = await q('SELECT id FROM partner_depots WHERE id = :i AND deleted_at IS NULL', { i: id }); if (!d) throw err(404, 'Depot not found.');
  await run('UPDATE partner_depots SET admin_status = :s, admin_note = :n, admin_by = :u, admin_at = :t, updated_at = :t WHERE id = :i', { s: status, n: note || null, u: (user && user.name) || null, t: new Date(), i: id });
  return { id: Number(id), admin_status: status };
}
/** Report: per depot visits, average / longest time inside (pairing enter with the next exit of the same vehicle), plus off-route events per transporter. */
async function report(days) {
  const since = new Date(Date.now() - Math.min(Math.max(Number(days) || 30, 1), 365) * 86400000);
  const ev = await q("SELECT e.depot_id, e.vehicle_id, e.event, e.occurred_at FROM geofence_events e WHERE e.depot_id IS NOT NULL AND e.event IN ('enter','exit') AND e.occurred_at >= :s ORDER BY e.depot_id, e.vehicle_id, e.occurred_at", { s: since });
  const stat = {}; let open = null;
  for (const e of ev) {
    const k = `${e.depot_id}:${e.vehicle_id}`; const st = (stat[e.depot_id] = stat[e.depot_id] || { visits: 0, mins: [] });
    if (e.event === 'enter') { st.visits++; open = open || {}; open[k] = new Date(e.occurred_at).getTime(); }
    else if (open && open[k]) { st.mins.push((new Date(e.occurred_at).getTime() - open[k]) / 60000); delete open[k]; }
  }
  const depots = await q('SELECT d.id, d.name, d.type, t.name AS transporter_name FROM partner_depots d LEFT JOIN transporters t ON t.id = d.transporter_id WHERE d.deleted_at IS NULL');
  const byDepot = depots.filter((d) => stat[d.id]).map((d) => { const m = stat[d.id].mins; return { depot_id: d.id, depot: d.name, type: d.type, transporter: d.transporter_name, visits: stat[d.id].visits, completed_stays: m.length, avg_minutes: m.length ? +(m.reduce((a, b) => a + b, 0) / m.length).toFixed(1) : null, longest_minutes: m.length ? +Math.max(...m).toFixed(1) : null }; }).sort((a, b) => b.visits - a.visits);
  const dev = await q("SELECT t.name AS transporter_name, e.event, COUNT(*) AS n FROM geofence_events e LEFT JOIN transporters t ON t.id = e.transporter_id WHERE e.event IN ('off_route','late','missed_checkpoint','stopped_too_long','gps_lost') AND e.occurred_at >= :s GROUP BY t.name, e.event", { s: since });
  const by = {}; for (const r of dev) { const o = (by[r.transporter_name || 'Unknown'] = by[r.transporter_name || 'Unknown'] || { transporter: r.transporter_name || 'Unknown', off_route: 0, late: 0, missed_checkpoint: 0, stopped_too_long: 0, gps_lost: 0 }); o[r.event] = Number(r.n); }
  return { days: Number(days) || 30, depots: byDepot, deviations: Object.values(by).sort((a, b) => (b.off_route + b.late) - (a.off_route + a.late)) };
}
const csv = (rows, cols) => '\ufeff' + [cols.map((c) => c[1]).join(',')].concat(rows.map((r) => cols.map((c) => `"${String(r[c[0]] == null ? '' : r[c[0]]).replace(/"/g, '""')}"`).join(','))).join('\n');
module.exports = { list, setStatus, report, csv, STATUSES };
