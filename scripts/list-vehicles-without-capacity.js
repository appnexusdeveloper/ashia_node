'use strict';
/** Read only. Lists vehicles that cannot be matched to a customer's vehicle class. Usage: node scripts/list-vehicles-without-capacity.js */
const { sequelize } = require('../src/models');
const SA = require('../src/services/SmartAlert');

(async () => {
  const q = (sql) => sequelize.query(sql, { type: 'SELECT' });
  const classes = await q('SELECT code, name FROM rp_vehicle_classes');
  const known = new Set(classes.flatMap((c) => [c.code, c.name]).map((x) => String(x).toLowerCase()));
  const vehicles = await q('SELECT v.*, t.name transporter_name FROM vehicles v LEFT JOIN transporters t ON t.id = v.transporter_id WHERE v.deleted_at IS NULL ORDER BY v.id');
  const rows = vehicles.map((v) => ({ id: v.id, plate: v.plate, transporter: v.transporter_name, type: v.type, capacity: v.capacity, capacity_kg: SA.capacityKg(v) || null, vehicle_class: v.vehicle_class }));
  const noCapacity = (r) => !r.capacity_kg; const noClass = (r) => ![r.vehicle_class, r.type].some((x) => x && known.has(String(x).toLowerCase()));
  console.log(`${vehicles.length} vehicle(s). No capacity: ${rows.filter(noCapacity).length}. No class: ${rows.filter(noClass).length}. Neither (never offered a class booking): ${rows.filter((r) => noCapacity(r) && noClass(r)).length}.`);
  console.table(rows.filter((r) => noCapacity(r) || noClass(r)));
  await sequelize.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
