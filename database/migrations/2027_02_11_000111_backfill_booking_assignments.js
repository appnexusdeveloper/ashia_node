'use strict';
/**
 * Backfill: smart-alert bookings whose transporter / vehicle / driver were assigned before the booking page was wired to the assignment
 * (booking 76: Gomti Road Lines, DL01TST0001, Rinku Singh) show "—" under Transportation Requirements and have no assignment history.
 * Copies them from booking_offers (the source of truth) and adds one dated history entry per booking. Idempotent; never overwrites a value that is already set.
 */
module.exports = {
  async up({ context: qi }) {
    const sq = qi.sequelize; const q = (sql, r) => sq.query(sql, { replacements: r || {}, type: 'SELECT' }); const run = (sql, r) => sq.query(sql, { replacements: r || {} });
    const offers = await q('SELECT booking_id, transporter_id, vehicle_id, driver_id, booking_status FROM booking_offers WHERE transporter_id IS NOT NULL AND (vehicle_id IS NOT NULL OR driver_id IS NOT NULL)');
    const n = new Date();
    for (const o of offers) {
      const ex = (await q('SELECT id, transporter_id, vehicle_id, driver_id FROM booking_transport_requirements WHERE booking_id = :b', { b: o.booking_id }))[0];
      let changed = false;
      if (ex) {
        const sets = []; const rp = { b: o.booking_id, n };
        if (!ex.transporter_id && o.transporter_id) { sets.push('transporter_id = :t'); rp.t = o.transporter_id; }
        if (!ex.vehicle_id && o.vehicle_id) { sets.push('vehicle_id = :v'); rp.v = o.vehicle_id; }
        if (!ex.driver_id && o.driver_id) { sets.push('driver_id = :d'); rp.d = o.driver_id; }
        if (sets.length) { await run(`UPDATE booking_transport_requirements SET ${sets.join(', ')}, updated_at = :n WHERE booking_id = :b`, rp); changed = true; }
      } else {
        await run('INSERT INTO booking_transport_requirements (booking_id, transporter_id, vehicle_id, driver_id, created_at, updated_at) VALUES (:b,:t,:v,:d,:n,:n)', { b: o.booking_id, t: o.transporter_id, v: o.vehicle_id || null, d: o.driver_id || null, n }); changed = true;
      }
      const has = (await q("SELECT id FROM booking_status_history WHERE booking_id = :b AND kind = 'assignment' LIMIT 1", { b: o.booking_id }))[0];
      if (!has) {
        const tr = (await q('SELECT name FROM transporters WHERE id = :i', { i: o.transporter_id }))[0]; const v = o.vehicle_id ? (await q('SELECT plate FROM vehicles WHERE id = :i', { i: o.vehicle_id }))[0] : null; const d = o.driver_id ? (await q('SELECT name FROM drivers WHERE id = :i', { i: o.driver_id }))[0] : null;
        const action = o.driver_id ? 'Driver assigned' : 'Vehicle assigned';
        await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,:r,'System (backfill)','system',:n)", { b: o.booking_id, a: action, r: [tr && `Transporter ${tr.name}`, v && `Vehicle ${v.plate}`, d && `Driver ${d.name}`, `Trip stage ${o.booking_status}`].filter(Boolean).join(' · ').slice(0, 500), n });
      }
    }
  },
  async down() { /* data backfill: nothing to undo */ },
};
