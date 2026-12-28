'use strict';
/**
 * Customer phone numbers to E.164.
 *   node scripts/normalize-customer-phones.js           report only: changes, duplicates, numbers that cannot be converted
 *   node scripts/normalize-customer-phones.js --apply   write the changes; duplicates and unconvertible numbers are never touched
 * Nothing is merged or deleted.
 */
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { sequelize } = require('../src/models');
const P = require('../src/services/PhoneNumbers');

const apply = process.argv.includes('--apply');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const CUSTOMER_ACCOUNT = (r) => ['individual', 'company'].includes(r.role) && !['transporter', 'fleet_owner', 'driver'].includes(r.account_type);

(async () => {
  const sources = [
    { table: 'app_accounts', col: 'phone', rows: await q('SELECT id, name, phone, country, role, account_type FROM app_accounts') },
    { table: 'customers', col: 'phone', rows: await q('SELECT id, code, name, phone, country, user_id FROM customers WHERE deleted_at IS NULL') },
    { table: 'customer_requests', col: 'phone', rows: await q('SELECT id, ref, name, phone, country FROM customer_requests WHERE deleted_at IS NULL') },
    { table: 'customer_profiles', col: 'alt_phone', rows: await q('SELECT p.id, p.alt_phone AS phone, c.country FROM customer_profiles p LEFT JOIN customers c ON c.id = p.customer_id') },
  ];
  const label = (t, r) => `${t} #${r.id}${r.code || r.ref ? ` ${r.code || r.ref}` : ''}${r.name ? ` "${r.name}"` : ''} [${r.phone}]`;
  const held = new Set(); const duplicates = [];

  // Duplicates: two logins, or two customer records, that end up on the same number.
  for (const s of sources.slice(0, 2)) {
    const groups = new Map();
    for (const r of s.rows) { if (!r.phone) continue; const k = P.toE164(r.phone, r.country) || P.clean(r.phone); (groups.get(k) || groups.set(k, []).get(k)).push(r); }
    for (const [k, g] of groups) {
      if (g.length < 2 || (s.table === 'app_accounts' && !g.some(CUSTOMER_ACCOUNT))) continue;
      duplicates.push({ k, lines: g.map((r) => label(s.table, r)) }); g.forEach((r) => held.add(`${s.table}:${r.id}`));
    }
  }
  // A customer record with no login whose number already belongs to a login that has its own record.
  const [accounts, customers] = [sources[0].rows.filter(CUSTOMER_ACCOUNT), sources[1].rows];
  for (const c of customers.filter((x) => !x.user_id && x.phone)) {
    const k = P.toE164(c.phone, c.country); if (!k) continue;
    const a = accounts.find((x) => x.phone && P.toE164(x.phone, x.country) === k && customers.some((y) => String(y.user_id) === String(x.id)));
    if (a) { duplicates.push({ k, lines: [label('customers', c), label('app_accounts', a)] }); held.add(`customers:${c.id}`); }
  }

  const changes = []; const unknown = [];
  for (const s of sources) {
    for (const r of s.rows) {
      if (!r.phone || (s.table === 'app_accounts' && !CUSTOMER_ACCOUNT(r))) continue;
      const to = P.toE164(r.phone, r.country);
      if (!to) unknown.push(label(s.table, r));
      else if (to !== r.phone && !held.has(`${s.table}:${r.id}`)) changes.push({ table: s.table, col: s.col, id: r.id, from: r.phone, to });
    }
  }

  console.log(`\nDUPLICATES (left unchanged, resolve by hand): ${duplicates.length}`);
  for (const d of duplicates) console.log(`  ${d.k}\n    ${d.lines.join('\n    ')}`);
  console.log(`\nCANNOT CONVERT (country unknown or wrong length, left unchanged): ${unknown.length}`);
  for (const u of unknown) console.log(`  ${u}`);
  console.log(`\n${apply ? 'CHANGING' : 'WOULD CHANGE'}: ${changes.length}`);
  for (const c of changes) console.log(`  ${c.table} #${c.id}: ${c.from} -> ${c.to}`);

  if (apply && changes.length) {
    const backup = path.join(__dirname, '..', 'database', `phone-backup-${Date.now()}.json`);
    fs.writeFileSync(backup, JSON.stringify(changes, null, 1));
    await sequelize.transaction(async (transaction) => {
      for (const c of changes) await sequelize.query(`UPDATE ${c.table} SET ${c.col} = :to WHERE id = :id AND ${c.col} = :from`, { replacements: c, transaction });
    });
    console.log(`\nDone. Old values saved to ${backup}`);
  } else if (!apply) console.log('\nReport only. Run again with --apply to write the changes.');
  await sequelize.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
