'use strict';
// Smoke test: DB_DIALECT=sqlite DB_STORAGE=<scratch>.sqlite node src/database/migrate.js up && node scripts/verify-billing.js
const assert = require('assert');
const models = require('../src/models');
const Billing = require('../src/services/Billing');
const Expenses = require('../src/services/Expenses');

(async () => {
  const { Customer, Invoice, Payment } = models;
  const c = await Customer.create({ name: 'Verify Co', status: 'Active' }).catch(() => Customer.findOne());
  const inv = await Invoice.create({ number: 'INV-VERIFY', customer_id: c.id, amount: 100, paid: 0, issued_on: '2026-11-01', due_on: '2026-12-01' });
  const p = await Billing.save('transactions', null, { 1: 'INV-VERIFY', 3: 'Cash', 4: 60, 5: 1, 6: '', 7: 'Success' });
  assert(/^TXN-\d+$/.test(p.number));
  await inv.reload();
  assert.strictEqual(Number(inv.paid), 60);
  await assert.rejects(Billing.save('transactions', null, { 1: 'INV-VERIFY', 3: 'Cash', 4: 60, 5: '', 6: '', 7: 'Success' }), (e) => /exceeds the outstanding balance \(40\.00\)/.test(JSON.stringify(e) + e.message));
  await assert.rejects(Billing.delete('transactions', p.id));
  await assert.rejects(Expenses.save('expenses', null, { 1: 'Fuel', 4: -1 }));
  console.log('verify-billing OK');
  await models.sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
