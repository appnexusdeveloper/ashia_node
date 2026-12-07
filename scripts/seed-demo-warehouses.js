'use strict';
/**
 * Demo Chad warehouses for the customer app's warehousing booking (idempotent, matched by name). Usage: node scripts/seed-demo-warehouses.js
 * Names, addresses and rates are PLACEHOLDERS: replace them with the real warehouses (Admin -> Smart Warehouse) and real rates.
 * The app only lists warehouses that are Operational and have rate_per_m2 > 0.
 */
require('dotenv').config();
const { sequelize } = require('../src/models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });

const ROWS = [
  { name: "N'Djamena Central Hub", city: "N'Djamena", address: 'Zone Industrielle, Route de Farcha, N\'Djamena', types: ['Ambient', 'Cold Chain', 'Bonded'], capacity: 5000, rate: 2500 },
  { name: 'Moundou Distribution Depot', city: 'Moundou', address: 'Route de Kélo, Moundou', types: ['Ambient', 'Bonded'], capacity: 2500, rate: 1800 },
  { name: 'Sarh Agri Store', city: 'Sarh', address: 'Quartier Kassaï, Sarh', types: ['Ambient'], capacity: 1500, rate: 1500 },
  { name: 'Abéché Cross-border Depot', city: 'Abéché', address: 'Route de Biltine, Abéché', types: ['Ambient', 'Bonded'], capacity: 2000, rate: 2000 },
];

(async () => {
  const t = new Date();
  for (const r of ROWS) {
    const [ex] = await q('SELECT id FROM warehouses WHERE name=:n', { n: r.name });
    if (ex) { await sequelize.query('UPDATE warehouses SET address=:a, storage_types=:s, rate_per_m2=:r, updated_at=:t WHERE id=:i', { replacements: { a: r.address, s: JSON.stringify(r.types), r: r.rate, t, i: ex.id } }); continue; }
    await sequelize.query("INSERT INTO warehouses (name, city, capacity, type, status, address, storage_types, rate_per_m2, created_at, updated_at) VALUES (:n,:c,:cap,:ty,'Operational',:a,:s,:r,:t,:t)", { replacements: { n: r.name, c: r.city, cap: r.capacity, ty: r.types[0], a: r.address, s: JSON.stringify(r.types), r: r.rate, t } });
  }
  console.log(await q('SELECT id, name, city, type, capacity, rate_per_m2, storage_types FROM warehouses WHERE rate_per_m2 > 0 ORDER BY id'));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
