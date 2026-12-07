'use strict';
/**
 * One-off, NON-destructive data copy: existing Laravel MySQL database -> the Node target database (PostgreSQL).
 *
 *   node scripts/copy-mysql-to-postgres.js [--dry-run] [--force-append] [--include-ephemeral] [--batch=500]
 *
 * Source env : MYSQL_HOST (127.0.0.1) MYSQL_PORT (3306) MYSQL_DATABASE (ashia_logistics) MYSQL_USERNAME (root) MYSQL_PASSWORD ()
 *              (testing aid: MYSQL_DIALECT=sqlite MYSQL_STORAGE=<file> reads a sqlite file instead)
 * Target env : DB_DIALECT (postgres) DB_HOST DB_PORT DB_DATABASE DB_USERNAME DB_PASSWORD  (same as the app; run `npm run migrate` first)
 *
 * Behaviour
 *  - Tables are copied in FK-dependency order, ids preserved, only columns present on both sides.
 *  - A target table that already holds rows is REFUSED (script aborts before writing anything) unless --force-append is given;
 *    with --force-append rows are inserted with ON CONFLICT DO NOTHING (existing ids are never overwritten).
 *    `branches` is reference data seeded by the migration: it is allowed to be non-empty when every target row equals the source row
 *    with the same id, in which case only missing rows are added.
 *  - Never drops / truncates / updates anything. Everything runs in ONE target transaction (all or nothing; --dry-run rolls back).
 *  - Conversions: tinyint(1) -> boolean, JSON -> json text, DATE/DATETIME strings kept as-is ('0000-00-00...' -> NULL), decimals stay exact.
 *  - After copying, every serial/identity sequence is reset with setval(max(id)).
 *  - Transient tables (sessions, cache, cache_locks, jobs, job_batches, failed_jobs) and `migrations` are skipped
 *    (the Node migration runner already recorded its own state) unless --include-ephemeral is given (that includes them, except migrations).
 */
const path = require('path');
try { require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true }); } catch (e) { /* optional */ }
const { Sequelize, QueryTypes } = require('sequelize');
const { sequelize: target, dialect: targetDialect } = require('../src/config/database');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const DRY = has('--dry-run');
const FORCE = has('--force-append');
const EPHEMERAL = has('--include-ephemeral');
const BATCH = Number((argv.find((a) => a.startsWith('--batch=')) || '--batch=500').split('=')[1]) || 500;

/** FK dependency order (parents first). */
const ORDER = [
  'branches', 'users', 'password_reset_tokens',
  'customers', 'transporters', 'drivers', 'vehicles', 'warehouses', 'agents', 'vendors', 'departments', 'campaigns', 'offers',
  'bookings', 'shipments', 'invoices', 'payments', 'transporter_payouts', 'driver_payouts', 'dispatches',
  'inventory_items', 'stock_movements', 'expenses', 'complaints', 'claims', 'customs_declarations',
  'employees', 'leads', 'tickets', 'commissions', 'status_histories',
  'dataset_records', 'dataset_meta', 'form_entries', 'portal_settings', 'block_overrides', 'action_log',
];
const EPHEMERAL_TABLES = ['sessions', 'cache', 'cache_locks', 'jobs', 'job_batches', 'failed_jobs'];

function sourceConnection() {
  const e = process.env;
  const dialect = e.MYSQL_DIALECT || 'mysql';
  if (dialect === 'sqlite') return new Sequelize({ dialect, storage: e.MYSQL_STORAGE, logging: false });
  return new Sequelize(e.MYSQL_DATABASE || 'ashia_logistics', e.MYSQL_USERNAME || 'root', e.MYSQL_PASSWORD || '', {
    dialect: 'mysql', host: e.MYSQL_HOST || '127.0.0.1', port: Number(e.MYSQL_PORT || 3306), logging: false,
    dialectOptions: { dateStrings: true, typeCast: true, decimalNumbers: false },
  });
}

const q = (s) => target.getQueryInterface().quoteIdentifier(s);

function convert(value, tcol) {
  if (value === null || value === undefined) return null;
  const t = String(tcol.type || '').toUpperCase();
  if (/BOOL/.test(t)) return value === true || value === 1 || value === '1' || value === 'true';
  if (/JSON/.test(t)) return typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof value === 'string' && /^0000-00-00/.test(value)) return null;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Date) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function main() {
  const source = sourceConnection();
  await source.authenticate();
  await target.authenticate();
  const srcTables = (await source.getQueryInterface().showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || t.name));
  const tgtTables = (await target.getQueryInterface().showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || t.name));
  const tables = ORDER.concat(EPHEMERAL ? EPHEMERAL_TABLES : []);
  const report = [];

  // ---- 1. pre-flight: refuse non-empty targets (nothing written yet)
  const plan = [];
  for (const table of tables) {
    if (!srcTables.includes(table)) { report.push(`skip   ${table} (not in source)`); continue; }
    if (!tgtTables.includes(table)) throw new Error(`Target table "${table}" is missing - run "npm run migrate" first.`);
    const [{ n }] = await target.query(`SELECT COUNT(*) AS n FROM ${q(table)}`, { type: QueryTypes.SELECT });
    const existing = Number(n);
    let mode = 'insert';
    if (existing > 0) {
      if (table === 'branches' && (await branchesCompatible(source))) mode = 'conflict-skip';
      else if (FORCE) mode = 'conflict-skip';
      else throw new Error(`Refusing: target table "${table}" already has ${existing} row(s). Re-run with --force-append to append only missing ids.`);
    }
    plan.push({ table, mode });
  }

  // source metadata is read up-front: queries inside the target transaction must never touch the source connection except with transaction: null
  const meta = {};
  for (const { table } of plan) {
    const [{ n }] = await source.query(`SELECT COUNT(*) AS n FROM ${source.getQueryInterface().quoteIdentifier(table)}`, { type: QueryTypes.SELECT });
    meta[table] = { scols: await source.getQueryInterface().describeTable(table), n: Number(n) };
  }

  // ---- 2. copy inside a single target transaction
  const totals = {};
  await target.transaction(async () => {
    for (const { table, mode } of plan) {
      const scols = meta[table].scols;
      const tcols = await target.getQueryInterface().describeTable(table);
      const cols = Object.keys(scols).filter((c) => tcols[c]);
      const orderBy = scols.id ? ' ORDER BY id' : '';
      const n = meta[table].n;
      let copied = 0;
      for (let off = 0; off < Number(n); off += BATCH) {
        const rows = await source.query(`SELECT * FROM ${source.getQueryInterface().quoteIdentifier(table)}${orderBy} LIMIT ${BATCH} OFFSET ${off}`, { type: QueryTypes.SELECT, transaction: null });
        if (!rows.length) break;
        const binds = [];
        const values = rows.map((r) => `(${cols.map((c) => { binds.push(convert(r[c], tcols[c])); return '?'; }).join(', ')})`).join(', ');
        const conflict = mode === 'conflict-skip' ? ' ON CONFLICT DO NOTHING' : '';
        await target.query(`INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES ${values}${conflict}`, { replacements: binds, type: QueryTypes.INSERT });
        copied += rows.length;
      }
      totals[table] = copied;
      report.push(`copied ${table}: ${copied}/${n} row(s)${mode === 'conflict-skip' ? ' (append, existing ids kept)' : ''}`);
      if (targetDialect === 'postgres' && tcols.id) {
        await target.query(`SELECT setval(pg_get_serial_sequence(:t, 'id'), COALESCE((SELECT MAX(id) FROM ${q(table)}), 1), (SELECT MAX(id) IS NOT NULL FROM ${q(table)}))`, { replacements: { t: `"${table}"` }, type: QueryTypes.SELECT });
      }
    }
    if (DRY) throw Object.assign(new Error('dry-run'), { dryRun: true });
  }).catch((e) => { if (!e.dryRun) throw e; report.push('DRY RUN: transaction rolled back, nothing written.'); });

  report.forEach((l) => console.log(l));
  if (!DRY) console.log('Done. Sequences reset.');
  await source.close();
}

/** branches is migration-seeded reference data: compatible when each target row equals the source row with the same id. */
async function branchesCompatible(source) {
  const [src, tgt] = [
    await source.query('SELECT id, code, city, country FROM branches', { type: QueryTypes.SELECT }),
    await target.query('SELECT id, code, city, country FROM branches', { type: QueryTypes.SELECT }),
  ];
  const byId = new Map(src.map((r) => [Number(r.id), r]));
  return tgt.every((t) => { const s = byId.get(Number(t.id)); return s && s.code === t.code && s.city === t.city && s.country === t.country; });
}

main().then(() => target.close()).catch(async (e) => { console.error(e.message || e); process.exitCode = 1; await target.close().catch(() => {}); });
