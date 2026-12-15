'use strict';
/** API request tracing: every /api response carries X-Request-Id; slow (>3 s), aborted and timed-out requests are written to storage/logs/api-slow.log
 *  so a client-side "no response" can be matched to the server. A request still unanswered after API_REQUEST_TIMEOUT_MS (default 25 s) gets a 503 instead of hanging. */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { requestId } = require('../utils/apiResponse');
const FILE = path.join(config.paths.storage, 'logs', 'api-slow.log');
const SLOW = Number(process.env.API_SLOW_MS || 3000); const LIMIT = Number(process.env.API_REQUEST_TIMEOUT_MS || 25000);
const write = (kind, req, ms, status) => { try { fs.appendFileSync(FILE, `${new Date().toISOString()} ${kind} ${req.method} ${req.originalUrl.split('?')[0]} status=${status} ms=${ms} id=${req.requestId} ip=${req.ip}\n`); } catch (_) { /* logging must never break a request */ } };

// Idempotency-Key replay: a repeated POST with the same key (same caller + path) returns the first 2xx result instead of creating a second record.
// A retry that arrives while the first is still running waits for it. Kept in memory (single process) for 24 h.
const crypto = require('crypto'); const IDEM = new Map(); const TTL = 24 * 3600 * 1000;
const sweep = () => { if (IDEM.size < 2000) return; const now = Date.now(); for (const [k, v] of IDEM) if (v.done && now - v.at > TTL) IDEM.delete(k); };

module.exports = (req, res, next) => {
  const t0 = Date.now(); const id = requestId(req); res.setHeader('X-Request-Id', id);
  const rawKey = req.method === 'POST' ? String(req.get('Idempotency-Key') || '').slice(0, 120) : '';
  const k = rawKey ? crypto.createHash('sha1').update([req.get('Authorization') || req.ip, req.originalUrl.split('?')[0], rawKey].join('|')).digest('hex') : null;
  const track = () => {
    const timer = setTimeout(() => { if (!res.headersSent) { write('TIMEOUT', req, Date.now() - t0, 503); res.status(503).json({ success: false, error: { code: 'SERVER_BUSY', message: 'The server took too long to answer. Please retry.', field_errors: {}, request_id: id } }); } }, LIMIT);
    timer.unref(); if (k || /multipart/i.test(req.headers['content-type'] || '')) clearTimeout(timer);   // keyed requests are retried by the client and replayed; slow uploads are not stuck requests
    res.on('finish', () => { clearTimeout(timer); const ms = Date.now() - t0; if (ms >= SLOW) write('SLOW', req, ms, res.statusCode); });
    res.on('close', () => { clearTimeout(timer); if (!res.writableFinished) write('ABORTED', req, Date.now() - t0, res.statusCode); });
  };
  if (!k) { track(); return next(); }
  const run = () => {
    const e = IDEM.get(k);
    if (e && e.done) { res.setHeader('Idempotent-Replayed', 'true'); return res.status(e.status).json(e.body); }
    if (e && e.pending) return e.pending.then(run);
    let release; const pending = new Promise((r) => { release = r; }); IDEM.set(k, { pending });
    const orig = res.json.bind(res);
    res.json = (body) => { if (res.statusCode >= 200 && res.statusCode < 300) { IDEM.set(k, { done: true, status: res.statusCode, body, at: Date.now() }); sweep(); } else IDEM.delete(k); release(); return orig(body); };
    res.on('close', () => { const cur = IDEM.get(k); if (cur && cur.pending === pending) { IDEM.delete(k); release(); } });
    track(); next();
  };
  run();
};
