'use strict';
const schema = require('../schema');

/**
 * `users` = portal staff only. Customer / driver / partner (transporter) mobile-app accounts live in `app_accounts`.
 * Existing app rows are COPIED with their ids unchanged (customers.user_id, drivers.user_id, transporters.user_id, api_refresh_tokens... stay valid),
 * then removed from `users`. New app ids start at 1,000,000 so they never collide with a staff id.
 */
const APP_ROLES = ['individual', 'company', 'shipper', 'driver', 'transporter', 'fleet_owner'];
const WHERE = `(account_type IS NOT NULL OR role IN (${APP_ROLES.map((r) => `'${r}'`).join(',')}))`;
const COLS = ['id', 'name', 'email', 'email_verified_at', 'phone_verified_at', 'firebase_verified_at', 'password', 'remember_token', 'role', 'is_active', 'branch_id', 'phone', 'partner_id', 'partner_status', 'locale', 'country', 'account_type', 'scope_transporter_id', 'created_at', 'updated_at'];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const sq = S.sequelize; const pg = sq.getDialect() === 'postgres';
    await S.create('app_accounts', {
      id: S.id(), name: S.string().nullable(), email: S.string().nullable().unique(), email_verified_at: S.timestamp().nullable(), phone_verified_at: S.timestamp().nullable(),
      firebase_verified_at: S.timestamp().nullable(), password: S.string().nullable(), remember_token: S.string(100).nullable(), role: S.string(40).nullable(), is_active: S.boolean().def(true),
      branch_id: S.bigint().nullable(), phone: S.string(30).nullable().index(), partner_id: S.bigint().nullable(), partner_status: S.string(20).nullable(), locale: S.string(10).nullable(),
      country: S.string(2).nullable(), account_type: S.string(30).nullable().index(), scope_transporter_id: S.bigint().nullable(), ...S.timestamps(),
    });
    const have = new Set(Object.keys(await qi.describeTable('users')));
    const use = COLS.filter((c) => have.has(c)).join(', ');
    await sq.query(`INSERT INTO app_accounts (${use}) SELECT ${use} FROM users WHERE ${WHERE} AND id NOT IN (SELECT id FROM app_accounts)`);
    if (pg) {
      // Columns that hold app-account ids must not keep a foreign key to users (it would reject them / null them on delete).
      const fks = (await sq.query("SELECT conrelid::regclass::text AS tbl, conname, (SELECT attname FROM pg_attribute WHERE attrelid = conrelid AND attnum = conkey[1]) AS col FROM pg_constraint WHERE contype = 'f' AND confrelid = 'users'::regclass")).at(0);
      for (const f of fks) {
        const [[hit]] = await sq.query(`SELECT 1 AS x FROM ${f.tbl} WHERE ${f.col} IN (SELECT id FROM app_accounts) LIMIT 1`);
        if (hit || ['transporters.user_id', 'drivers.user_id', 'api_requests.user_id', 'driver_applications.submitted_by'].includes(`${f.tbl}.${f.col}`)) await sq.query(`ALTER TABLE ${f.tbl} DROP CONSTRAINT ${f.conname}`);
      }
    }
    const [[a]] = await sq.query(`SELECT COUNT(*) AS n FROM users WHERE ${WHERE}`); const [[b]] = await sq.query('SELECT COUNT(*) AS n FROM app_accounts');
    if (Number(b.n) < Number(a.n)) throw new Error('app_accounts copy incomplete; users left untouched');
    await sq.query(`DELETE FROM users WHERE ${WHERE}`);
    if (sq.getDialect() === 'sqlite') { await sq.query("DELETE FROM sqlite_sequence WHERE name = 'app_accounts'"); await sq.query("INSERT INTO sqlite_sequence (name, seq) VALUES ('app_accounts', (SELECT MAX(999999, COALESCE(MAX(id),0)) FROM app_accounts))"); }
    if (pg) await sq.query("SELECT setval(pg_get_serial_sequence('app_accounts','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM app_accounts), 999999) + 1, false)");
  },
  async down({ context: qi }) {
    const S = schema(qi); const sq = S.sequelize;
    const have = new Set(Object.keys(await qi.describeTable('users')));
    const use = COLS.filter((c) => have.has(c)).join(', ');
    await sq.query(`INSERT INTO users (${use}) SELECT ${use} FROM app_accounts WHERE id NOT IN (SELECT id FROM users)`);
    await S.drop('app_accounts');
  },
};
