'use strict';
/** Entry point: `npm start` (node server.js).. */
const http = require('node:http');
const config = require('./src/config');

async function main() {
  try { require('./src/support/StaticOtp').assertSafe(); } catch (e) { console.error('[server] ' + e.message); process.exit(1); }
  // Database connectivity (graceful message instead of a stack trace when it is not ready).
  try {
    const models = require('./src/models');
    await models.sequelize.authenticate();
    // IAM migration (users.username etc.) not applied yet: hide those columns from the User model so login and every page keep working until `npm run migrate` runs.
    try {
      const have = new Set((await models.sequelize.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'users'", { type: 'SELECT' })).map((r) => r.column_name));
      if (have.size && !have.has('username')) {
        for (const c of ['username', 'designation', 'department_id', 'user_type', 'account_status', 'failed_logins', 'locked_until', 'last_login_at', 'must_change_password', 'require_2fa', 'tfa_enabled', 'expires_at']) if (!have.has(c)) delete models.User.rawAttributes[c];
        models.User.refreshAttributes(); console.warn('[db] users table lacks the IAM columns: run `npm run migrate`. Running in compatibility mode.');
      }
    } catch (e) { /* non-fatal */ }
    let where = config.db.database;
    try { if (config.db.url) { const u = new URL(config.db.url); where = `${u.hostname} / ${u.pathname.slice(1)}`; } else where = `${config.db.host} / ${config.db.database}`; } catch (_) { /* keep default */ }
    console.log(`[db] DATABASE CONNECTED SUCCESSFULLY (${models.sequelize.getDialect()} @ ${where}, ssl=${config.db.ssl ? 'on' : 'off'})`);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && /models/.test(err.message)) console.warn('[db] src/models is not available yet - starting without a database (login and data screens will answer 503).');
    else console.warn(`[db] could not connect: ${err.message}\n     ${process.env.RENDER && !config.db.url ? 'DATABASE_URL is NOT set in the Render Environment tab. ' : ''}Check DATABASE_URL / DB_* settings, then run "npm run migrate" and "npm run seed". Starting anyway.`);
  }
  try { await require('./src/middleware/session').init(); } catch (err) { console.warn('[session] init failed:', err.message); }

  try { require('./src/integrations/wms').startMqtt(); require('./src/integrations/wms').startPolling(); require('./src/services/wms/billing').startScheduler(); } catch (err) { console.warn('[wms] integrations:', err.message); }
  const app = require('./src/app');
  const server = http.createServer(app);
  server.on('clientError', (err, socket) => { console.warn('[http] clientError', err.code || err.message); if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
  server.keepAliveTimeout = 65000; server.headersTimeout = 66000;   // Node's 5s default drops idle keep-alive sockets, so mobile clients fail their first request
  const startListening = (port, fallback = false) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      if (err.code === 'EADDRINUSE') console.error(`[server] port ${port} is already in use - stop the other process (no fallback port is used).`);
      console.error(`[server] could not listen on ${config.app.host}:${port}: ${err.message}`);
      process.exitCode = 1;
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const actualPort = server.address().port;
      if (!process.env.DISABLE_HEARTBEAT) { const tick = () => require('./src/services/MarketplaceHub').refresh(true).catch(() => {}); tick(); setInterval(tick, 60000).unref(); } // marketplace lifecycle: deadlines, expiry, reminders
      if (!process.env.DISABLE_HEARTBEAT) { const dsweep = () => require('./src/services/driver/core').sweep({ id: null, name: 'System' }).then((r) => console.log('[driver-sweep] done', JSON.stringify(r || {}))).catch((e) => console.error('[driver-sweep] failed', e && e.message)); setTimeout(dsweep, Number(process.env.DRIVER_SWEEP_FIRST_MS) || 45000).unref(); setInterval(dsweep, Number(process.env.DRIVER_SWEEP_INTERVAL_MS) || 6 * 3600 * 1000).unref(); } // driver licence/document expiry + renewal alerts
      if (!process.env.DISABLE_HEARTBEAT && String(process.env.MAPS_BACKFILL || 'on').toLowerCase() !== 'off') { const geo = () => require('./src/services/FleetGeo').backfill().catch(() => {}); setTimeout(geo, 45000).unref(); setInterval(geo, 30 * 60 * 1000).unref(); }   // pickup/delivery coordinates for loads
      if (!process.env.DISABLE_HEARTBEAT) { const sq = () => require('./src/services/SmartAlert').expireDue().catch((e) => console.error('[smart-alert-expire]', e && e.message)); setTimeout(sq, 45000).unref(); setInterval(sq, 5 * 60 * 1000).unref(); } // close bookings whose quotation deadline passed and tell the transporters
      if (!process.env.DISABLE_HEARTBEAT) { const xbt = () => require('./src/services/CrossBorderExceptions').tick().catch((e) => console.error('[cross-border-tick]', e && e.message)); setTimeout(xbt, 90000).unref(); setInterval(xbt, 10 * 60 * 1000).unref(); } // cross-border: expire legs/quotes, recompute ETAs, relay escalation
      if (!process.env.DISABLE_HEARTBEAT) { const remind = () => require('./src/services/BusinessExtras').dailyReminders().catch(() => {}); setTimeout(remind, 60000); setInterval(remind, 60 * 60 * 1000).unref?.(); }
      if (!process.env.DISABLE_HEARTBEAT) { const fin = () => require('./src/finance/Sync').run({}).then(() => require('./src/finance/Invoices').dueNotices()).catch((e) => console.error('[finance-sync] failed', e && e.message)); setTimeout(fin, 20000).unref(); setInterval(fin, 15 * 60 * 1000).unref(); } // finance: post legacy payments/payouts/expenses to the ledger, due/overdue notices
      if (!process.env.DISABLE_HEARTBEAT) { const wmsTick = () => require('./src/services/wms/controls').maintenance().catch((e) => console.error('[wms-tick]', e && e.message)); setTimeout(wmsTick, 60000).unref(); setInterval(wmsTick, 5 * 60 * 1000).unref(); } // warehouse: expire holds and stock, stale sensors, bond expiry
      try { require('./src/services/support/cases').startSweeper(); } catch (e) { console.error('[support-sla] not started', e && e.message); }
      if (!process.env.DISABLE_HEARTBEAT) { const crm = () => require('./src/services/Crm').tick().catch((e) => console.error('[crm-tick]', e && e.message)); setTimeout(crm, 15000).unref(); setInterval(crm, 60 * 1000).unref(); } // CRM: scheduled campaigns, offer expiry

      if (!process.env.DISABLE_HEARTBEAT) { const pcl = () => require('./src/services/ParcelFlow').sweep().catch((e) => console.error('[parcel-sweep]', e && e.message)); setTimeout(pcl, 30000).unref(); setInterval(pcl, 60 * 1000).unref(); } // parcels: payment check and expiry, lapsed offers, settlement retry
      if (!process.env.DISABLE_HEARTBEAT) { const sweep = () => require('./src/services/CustomerMgmt').sweep().catch(() => {}); setTimeout(sweep, 30000).unref(); setInterval(sweep, 6 * 3600 * 1000).unref(); } // customer document/KYC expiry + payment-due alerts
      // Warm-up: open the DB pool and load the app/partner route code now so the first mobile request is not the slow one.
      setImmediate(() => { const { sequelize } = require('./src/models'); sequelize.query('SELECT 1').then(() => require('./src/models').User.findOne({ attributes: ['id'] })).then(() => fetch(`http://127.0.0.1:${actualPort}/api/v1/app/config`)).then(() => fetch(`http://127.0.0.1:${actualPort}/api/v1/partner/dashboard`)).catch(() => {}); });
      console.log(`ASHIA Logistics portal listening on http://127.0.0.1:${actualPort} (${config.app.env})${fallback ? ' [fallback port]' : ''}`);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, config.app.host);
    require('./src/services/SmartAlert').startScheduler();   // closes expired quotation windows every minute
    setTimeout(() => { require('./src/services/driver/PartnerDriverSync').syncAll().catch(() => {}); }, 3000).unref();   // backfill app-added drivers + documents
  };
  startListening(config.app.port);
  const stop = (sig) => {
    console.log(`${sig} received, shutting down...`);
    server.close(async () => {
      try { const m = require('./src/models'); await m.sequelize.close(); } catch (_) { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));   // log and stay up: a crash here resets every client connection
main().catch((err) => { console.error(err); process.exit(1); });
