'use strict';
/** Illuminate\Cache\RateLimiter equivalent (in-memory). Used by AuthController::login. */
const hits = new Map(); // key -> { attempts, resetAt(ms) }
const nowMs = () => Date.now();

const RateLimiter = {
  hit(key, decaySeconds = 60) {
    let r = hits.get(key);
    if (!r || r.resetAt <= nowMs()) r = { attempts: 0, resetAt: nowMs() + decaySeconds * 1000 };
    r.attempts += 1;
    hits.set(key, r);
    return r.attempts;
  },
  attempts(key) { const r = hits.get(key); return r && r.resetAt > nowMs() ? r.attempts : 0; },
  tooManyAttempts(key, maxAttempts) {
    if (RateLimiter.attempts(key) >= maxAttempts) return true;
    return false;
  },
  /** seconds until the key is available again (Laravel returns max(0, ...)) */
  availableIn(key) { const r = hits.get(key); return r ? Math.max(0, Math.ceil((r.resetAt - nowMs()) / 1000)) : 0; },
  clear(key) { hits.delete(key); },
};
setInterval(() => { const t = nowMs(); for (const [k, r] of hits) if (r.resetAt <= t) hits.delete(k); }, 60000).unref();

module.exports = RateLimiter;
