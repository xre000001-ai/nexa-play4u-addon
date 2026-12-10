'use strict';

// Detached background 3x proxy pool trainer for Play4u (p4u-pool.js).
// Scans HTTP + SOCKS5 lists with 72 workers -> TLS + canary verification -> atomic save.

const fs = require('fs');
const path = require('path');
const p4uPool = require('./p4u-pool');

const PID_FILE = path.join(__dirname, '.p4u_daemon.pid');

(function singletonGuard() {
  try {
    const pid = Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim());
    if (pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        process.exit(0);
      } catch { /* stale pid */ }
    }
  } catch { /* no pid file */ }
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {}
  const cleanup = () => {
    try {
      if (Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim()) === process.pid) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {}
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    try { process.on(sig, () => { cleanup(); process.exit(0); }); } catch {}
  }
})();

const DAEMON_CAP_MB = Number(process.env.P4U_DCAP || 220);
setInterval(() => {
  try {
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    if (rss > DAEMON_CAP_MB) process.exit(0);
  } catch {}
}, 30000).unref();

const CYCLE_MS = Math.max(20000, Number(process.env.P4U_PX_CYCLE || 120000));

async function loop() {
  for (;;) {
    try {
      await p4uPool.scan({ daemon: true });
    } catch (e) {
      console.error('[p4u-daemon] err:', (e && e.message) || e);
    }
    const verified = p4uPool.okNodes().filter((n) => n.verified).length;
    const wait = verified < p4uPool.GOAL ? 15000 : CYCLE_MS;
    await new Promise((r) => setTimeout(r, wait));
  }
}

loop().catch(() => process.exit(1));
