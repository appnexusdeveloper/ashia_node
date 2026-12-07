'use strict';
/** Records JSON/API-style requests (status + latency) into api_requests; feeds the Integrations dashboards. */
const OpsLog = require('../services/OpsLog');

module.exports = function apiLog(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const p = req.originalUrl.split('?')[0];
    const api = p.startsWith('/admin/api') || p.startsWith('/admin/workflow') || p === '/admin/search' || (p.startsWith('/admin') && /json/.test(req.headers.accept || '') && !/text\/html/.test(req.headers.accept || ''));
    if (!api) return;
    OpsLog.api(req.method, p, res.statusCode, Number(process.hrtime.bigint() - started) / 1e6, req.user && req.user.id);
  });
  next();
};
