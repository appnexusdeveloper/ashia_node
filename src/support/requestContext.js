'use strict';
/**
 * Per-request context (AsyncLocalStorage). PHP "static" state that is set and reset around a single
 * request (e.g. Metrics::$ctx, Domain::window()/total()) MUST live here, never in module-level
 * variables, because Node serves many requests concurrently on one thread.
 *
 *   requestContext.run(() => {...})    // middleware wraps every request in this
 *   requestContext.get('key')          // read
 *   requestContext.set('key', value)   // write (no-op outside a run())
 *   requestContext.request()           // the current Express req (set by middleware), or null (CLI/seed)
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const als = new AsyncLocalStorage();
module.exports = {
  als,
  run(fn, init = {}) { return als.run(new Map(Object.entries(init)), fn); },
  get(k, d = undefined) { const s = als.getStore(); return s && s.has(k) ? s.get(k) : d; },
  set(k, v) { const s = als.getStore(); if (s) s.set(k, v); return v; },
  request() { return this.get('req', null); },
  user() { const r = this.request(); return r && r.user ? r.user : null; },
};
