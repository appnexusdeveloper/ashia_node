'use strict';
/** In-process runtime samples (last 60 minutes): requests per minute and CPU/memory load. Feeds the System Health charts. */
const os = require('node:os');

const MINUTES = 60;
const buckets = new Map();           // minute-start epoch -> { req, load, mem }
let prevCpu = process.cpuUsage(); let prevAt = Date.now();

const minute = () => Math.floor(Date.now() / 60000) * 60000;
function bucket() {
  const m = minute();
  if (!buckets.has(m)) {
    buckets.set(m, { req: 0, load: null, mem: null });
    for (const k of buckets.keys()) if (k < m - MINUTES * 60000) buckets.delete(k);
  }
  return buckets.get(m);
}

function middleware(req, res, next) { bucket().req++; next(); }

function sample() {
  const cpu = process.cpuUsage(); const now = Date.now();
  const used = (cpu.user - prevCpu.user + cpu.system - prevCpu.system) / 1000;          // ms of CPU
  const pct = Math.min(100, (used / Math.max(1, (now - prevAt) * os.cpus().length)) * 100);
  prevCpu = cpu; prevAt = now;
  const b = bucket(); b.load = Math.round(pct * 10) / 10; b.mem = Math.round((process.memoryUsage().rss / os.totalmem()) * 1000) / 10;
}
const timer = setInterval(sample, 30000); timer.unref();
sample();
// Uptime heartbeat: one row per minute while the process is alive (see OpsLog.heartbeat and the Uptime KPI).
if (process.env.DISABLE_HEARTBEAT !== '1') {
  const beat = () => require('../services/OpsLog').heartbeat().catch(() => {});
  setTimeout(beat, 2000).unref();
  const hb = setInterval(beat, 60000); hb.unref();
}

/** Last `n` minutes, oldest first. */
function series(n = 30) {
  const end = minute(); const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const t = end - i * 60000; const b = buckets.get(t);
    out.push({ label: new Date(t).toISOString().slice(11, 16), req: b ? b.req : 0, load: b && b.load !== null ? b.load : 0, mem: b && b.mem !== null ? b.mem : 0 });
  }
  return out;
}
module.exports = { middleware, series, sample };
