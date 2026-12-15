// Frees the dev port before starting so a stale node process never causes EADDRINUSE.
const { execSync } = require('child_process');
require('dotenv').config();
const port = process.env.PORT || 8000;
try {
  if (process.platform === 'win32') {
    const out = execSync(`netstat -ano -p tcp | findstr :${port}`, { encoding: 'utf8' });
    const pids = new Set();
    out.split(/\r?\n/).forEach((l) => {
      const c = l.trim().split(/\s+/);
      if (c[3] === 'LISTENING' && c[1].endsWith(':' + port)) pids.add(c[4]);
    });
    pids.forEach((p) => { if (p !== '0') { execSync(`taskkill /PID ${p} /F`); console.log(`[free-port] killed PID ${p} on :${port}`); } });
  } else {
    execSync(`lsof -ti tcp:${port} | xargs -r kill -9`, { stdio: 'ignore' });
  }
} catch (e) { /* nothing listening */ }
