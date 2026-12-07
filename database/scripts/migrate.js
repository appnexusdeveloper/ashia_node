'use strict';
/**
 * Umzug migration runner (Laravel-compatible `migrations` table: id, migration, batch).
 *   node src/database/migrate.js up            run pending migrations (one new batch)
 *   node src/database/migrate.js down [--step=N | --all]   roll back last batch (default) / N migrations / everything
 *   node src/database/migrate.js status        list ran / pending
 * Programmatic: const { up, down, status, createUmzug } = require('./migrate');
 * Names in the table are file names without extension (e.g. 2026_11_23_000014_add_customer_rating_to_shipments),
 * identical to Laravel's, so a database already migrated by Laravel is recognised and nothing is re-run.
 */
const path = require('path');
const { Umzug } = require('umzug');
const { sequelize, Sequelize } = require('../../src/config/database');

const DIR = path.join(__dirname, '..', 'migrations');
const qi = sequelize.getQueryInterface();

async function ensureTable() {
  const tables = (await qi.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || t.name));
  if (!tables.includes('migrations')) {
    await qi.createTable('migrations', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      migration: { type: Sequelize.STRING(255), allowNull: false },
      batch: { type: Sequelize.INTEGER, allowNull: false },
    });
  }
}

let currentBatch = null;
const storage = {
  async executed() {
    await ensureTable();
    const [rows] = await sequelize.query('SELECT migration FROM migrations ORDER BY batch, id');
    return rows.map((r) => r.migration);
  },
  async logMigration({ name }) {
    await ensureTable();
    if (currentBatch === null) {
      const [[r]] = await sequelize.query('SELECT MAX(batch) AS b FROM migrations');
      currentBatch = (Number(r && r.b) || 0) + 1;
    }
    await sequelize.query('INSERT INTO migrations (migration, batch) VALUES (:m, :b)', { replacements: { m: name.replace(/\.(js|php)$/, ''), b: currentBatch } });
  },
  async unlogMigration({ name }) {
    await sequelize.query('DELETE FROM migrations WHERE migration = :m', { replacements: { m: name.replace(/\.(js|php)$/, '') } });
  },
};

function createUmzug(logger = console) {
  return new Umzug({
    migrations: {
      glob: ['*.js', { cwd: DIR }],
      resolve: ({ name, path: p, context }) => {
        const mod = require(p);
        return { name: name.replace(/\.js$/, ''), up: () => mod.up({ context }), down: () => mod.down({ context }) };
      },
    },
    context: qi,
    storage,
    logger,
  });
}

async function up(logger) { currentBatch = null; return createUmzug(logger).up(); }

async function down({ step, all } = {}, logger) {
  await ensureTable();
  const umzug = createUmzug(logger);
  if (all) return umzug.down({ to: 0 });
  if (step) return umzug.down({ step: Number(step) });
  const [[r]] = await sequelize.query('SELECT MAX(batch) AS b FROM migrations');
  const [rows] = await sequelize.query('SELECT migration FROM migrations WHERE batch = :b ORDER BY id DESC', { replacements: { b: Number(r && r.b) || 0 } });
  const out = [];
  for (let i = 0; i < rows.length; i++) out.push(...(await umzug.down({ step: 1 })));
  return out;
}

async function status() {
  await ensureTable();
  const umzug = createUmzug();
  return { executed: (await umzug.executed()).map((m) => m.name), pending: (await umzug.pending()).map((m) => m.name) };
}

module.exports = { createUmzug, up, down, status, ensureTable };

if (require.main === module) {
  (async () => {
    const [cmd = 'up', ...args] = process.argv.slice(2);
    const log = { info: (m) => console.log(typeof m === 'string' ? m : JSON.stringify(m)), warn: console.warn, error: console.error, debug: () => {} };
    try {
      if (cmd === 'up') { const r = await up(log); console.log(`Migrated ${r.length} migration(s).`); }
      else if (cmd === 'down') {
        const opts = {};
        for (const a of args) { if (a === '--all') opts.all = true; const m = /^--step=(\d+)$/.exec(a); if (m) opts.step = m[1]; }
        const r = await down(opts, log); console.log(`Rolled back ${r.length} migration(s).`);
      } else if (cmd === 'status') {
        const s = await status();
        s.executed.forEach((n) => console.log(`Ran      ${n}`));
        s.pending.forEach((n) => console.log(`Pending  ${n}`));
      } else { console.error('Usage: migrate.js up|down|status'); process.exitCode = 1; }
    } catch (e) { console.error(e); process.exitCode = 1; } finally { await sequelize.close(); }
  })();
}
