'use strict';
/** Minimal Cache facade (Cache::put/get/forget/has/remember) with TTL, in process memory. */
const store = new Map();
const nowMs = () => Date.now();

const Cache = {
  /** @param ttlSeconds seconds (Laravel now()->addMinutes(10) => 600) */
  put(key, value, ttlSeconds = null) {
    store.set(key, { value, exp: ttlSeconds == null ? null : nowMs() + ttlSeconds * 1000 });
    return true;
  },
  get(key, def = null) {
    const r = store.get(key);
    if (!r) return def;
    if (r.exp !== null && r.exp <= nowMs()) { store.delete(key); return def; }
    return r.value;
  },
  has(key) { return Cache.get(key, undefined) !== undefined; },
  forget(key) { return store.delete(key); },
  async remember(key, ttl, fn) { const v = Cache.get(key, undefined); if (v !== undefined) return v; const n = await fn(); Cache.put(key, n, ttl); return n; },
  flush() { store.clear(); },
};
setInterval(() => { const t = nowMs(); for (const [k, r] of store) if (r.exp !== null && r.exp <= t) store.delete(k); }, 60000).unref();

module.exports = Cache;
