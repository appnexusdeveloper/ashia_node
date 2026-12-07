'use strict';
/** Entry point: `npm start` (node server.js).. */
const http = require('node:http');
const config = require('./src/config');

async function main() {
  // Database connectivity (graceful message instead of a stack trace when it is not ready).
  try {
    const models = require('./src/models');
    await models.sequelize.authenticate();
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
  server.keepAliveTimeout = 65000; server.headersTimeout = 66000;   // Node's 5s default drops idle keep-alive sockets, so mobile clients fail their first request
  const startListening = (port, fallback = false) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      if (err.code === 'EADDRINUSE' && port < config.app.port + 10) {
        const nextPort = port + 1;
        console.warn(`[server] port ${port} is already in use; trying ${nextPort} (set PORT in .env to choose a port).`);
        startListening(nextPort, true);
        return;
      }
      console.error(`[server] could not listen on ${config.app.host}:${port}: ${err.message}`);
      process.exitCode = 1;
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const actualPort = server.address().port;
      if (!process.env.DISABLE_HEARTBEAT) { const tick = () => require('./src/services/MarketplaceHub').refresh(true).catch(() => {}); tick(); setInterval(tick, 60000).unref(); } // marketplace lifecycle: deadlines, expiry, reminders
      if (!process.env.DISABLE_HEARTBEAT) { const dsweep = () => require('./src/services/driver/core').sweep({ id: null, name: 'System' }).then((r) => console.log('[driver-sweep] done', JSON.stringify(r || {}))).catch((e) => console.error('[driver-sweep] failed', e && e.message)); setTimeout(dsweep, Number(process.env.DRIVER_SWEEP_FIRST_MS) || 45000).unref(); setInterval(dsweep, Number(process.env.DRIVER_SWEEP_INTERVAL_MS) || 6 * 3600 * 1000).unref(); } // driver licence/document expiry + renewal alerts
      if (!process.env.DISABLE_HEARTBEAT) { const sweep = () => require('./src/services/CustomerMgmt').sweep().catch(() => {}); setTimeout(sweep, 30000).unref(); setInterval(sweep, 6 * 3600 * 1000).unref(); } // customer document/KYC expiry + payment-due alerts
      console.log(`ASHIA Logistics portal listening on http://127.0.0.1:${actualPort} (${config.app.env})${fallback ? ' [fallback port]' : ''}`);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, config.app.host);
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
main().catch((err) => { console.error(err); process.exit(1); });
