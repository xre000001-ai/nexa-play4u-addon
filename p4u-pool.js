#!/usr/bin/env node
/* p4u-pool.js — 3x Proxy Pool for Play4u / Settlar fallback (fetch & HLS relay fallback)
 *
 * - Supports both HTTP CONNECT (`host:port`) and SOCKS5 (`socks5://host:port`) proxies
 * - 3x pool capacity (GOAL=90, WORKERS=72 in daemon, KEEP=1200, MAX_NODES=4500)
 * - Detached background daemon (`p4u-pool-daemon.js`) prevents HTTP event-loop starvation
 */
'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { spawn } = require('child_process');

const SEED_FILE = path.join(__dirname, 'p4u_px_verified.json');
const POOL_FILE = process.env.ATL_POOL_FILE || '/tmp/p4u_px_verified.json';
const DAEMON_PID_FILE = path.join(__dirname, '.p4u_daemon.pid');
const ENABLED = String(process.env.ATL_PROXY || '1') !== '0';
const GOAL = Number(process.env.P4U_PX_GOAL || 90);
const COOL_MS = Number(process.env.P4U_PX_COOL || 90000);
const WORKERS = Number(process.env.P4U_PX_WORKERS || 72);
const CYCLE_MS = Number(process.env.P4U_PX_CYCLE || 120000);
const KEEP_NODES = Number(process.env.P4U_PX_KEEP || 1200);
const MAX_NODES = Number(process.env.P4U_PX_MAX_NODES || 4500);

const LISTS = [
  'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000',
  'https://free-proxy-list.net/ssl-proxy.html',
  'https://free-proxy-list.net/',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=8000&country=all&ssl=all&anonymity=all',
  'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
  'https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt',
  'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',
  'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt',
  'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt',
  'https://raw.githubusercontent.com/Thordata/awesome-free-proxy-list/main/proxies/http.txt',
  'https://proxyspace.pro/http.txt',
  'https://www.proxy-list.download/api/v1/get?type=http',
  'https://www.proxy-list.download/api/v1/get?type=https',
];

const SOCKS5_LISTS = [
  'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/socks5.txt',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=text&timeout=5000',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000&country=all',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt',
  'https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt',
  'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt',
  'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
];

const nodes = new Map();
const hostCool = new Map(); // host -> Map<px, untilTs>
let rr = 0;
let cycleAt = 0;
let lastDiskMtime = 0;
let daemonStarted = false;
let PROBE_HOST = process.env.P4U_PX_HOST || 'furiosamedia.vip';
const STATS = { fetches: 0, viaProxy: 0, direct: 0, fails: 0 };

function hostOfUrl(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
}
function isHostCooled(host, px) {
  if (!host) return false;
  const m = hostCool.get(host);
  if (!m) return false;
  const until = m.get(px);
  if (!until) return false;
  if (Date.now() >= until) { m.delete(px); return false; }
  return true;
}
function coolHostPx(host, px, ms = COOL_MS) {
  if (!host || !px) return;
  let m = hostCool.get(host);
  if (!m) { m = new Map(); hostCool.set(host, m); }
  m.set(px, Date.now() + ms);
}

function parseProxySpec(px) {
  const s = String(px || '').trim();
  const isSocks5 = /^socks5:\/\//i.test(s);
  const hp = s.replace(/^(?:socks5|https?):\/\//i, '');
  const i = hp.lastIndexOf(':');
  if (i <= 0) return null;
  const host = hp.slice(0, i);
  const port = Number(hp.slice(i + 1));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { isSocks5, host, port };
}

function connectTunnel(px, targetHost, targetPort, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const spec = parseProxySpec(px);
    if (!spec) return reject(new Error('bad-proxy'));
    let done = false;
    let sock = null;
    const to = setTimeout(() => fin(new Error('connect-timeout')), timeoutMs);
    function fin(err, val) {
      if (done) return;
      done = true;
      clearTimeout(to);
      if (err) {
        try { sock && sock.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    }

    sock = net.connect({ host: spec.host, port: spec.port });
    sock.once('error', (e) => fin(e));
    sock.once('connect', () => {
      if (!spec.isSocks5) {
        sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
        let buf = '';
        const onD = (d) => {
          buf += d.toString('latin1');
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (buf.length > 16384) { sock.removeListener('data', onD); fin(new Error('bad-connect')); }
            return;
          }
          sock.removeListener('data', onD);
          if (!/^HTTP\/1\.[01] 200/.test(buf.slice(0, idx))) return fin(new Error('proxy-refused'));
          fin(null, sock);
        };
        sock.on('data', onD);
        return;
      }

      // SOCKS5 greeting (no auth)
      let stage = 0;
      let sbuf = Buffer.alloc(0);
      const onS = (d) => {
        sbuf = Buffer.concat([sbuf, d]);
        if (stage === 0) {
          if (sbuf.length < 2) return;
          if (sbuf[0] !== 0x05 || sbuf[1] !== 0x00) {
            sock.removeListener('data', onS);
            return fin(new Error('socks5-auth'));
          }
          sbuf = sbuf.subarray(2);
          stage = 1;
          const hBuf = Buffer.from(targetHost, 'utf8');
          const req = Buffer.alloc(7 + hBuf.length);
          req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hBuf.length;
          hBuf.copy(req, 5);
          req.writeUInt16BE(Number(targetPort) || 443, 5 + hBuf.length);
          sock.write(req);
        }
        if (stage === 1) {
          if (sbuf.length < 4) return;
          const atyp = sbuf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : (sbuf.length >= 5 ? 7 + sbuf[4] : 999);
          if (sbuf.length < need) return;
          sock.removeListener('data', onS);
          if (sbuf[1] !== 0x00) return fin(new Error('socks5-refused'));
          fin(null, sock);
        }
      };
      sock.on('data', onS);
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

function ingestFile(filePath, preferFresh = false) {
  try {
    const st = fs.statSync(filePath);
    if (filePath === POOL_FILE) lastDiskMtime = st.mtimeMs;
    const j = JSON.parse(fs.readFileSync(filePath, 'utf8')) || {};
    for (const k of Object.keys(j)) {
      const rec = j[k] || {};
      const prev = nodes.get(k);
      const verified = rec.verified !== undefined ? !!rec.verified : true;
      const host = rec.host || PROBE_HOST;
      const ms = rec.ms || 3000;
      const ts = rec.ts || 0;
      if (!prev || preferFresh || ts > (prev.ts || 0)) {
        nodes.set(k, {
          px: k,
          ok: true,
          verified,
          host,
          ms,
          fails: prev ? Math.min(prev.fails || 0, 1) : 0,
          cool: prev && prev.cool > Date.now() ? prev.cool : 0,
          served: prev ? (prev.served || 0) : 0,
          ts,
        });
      }
    }
    return true;
  } catch {
    return false;
  }
}

function load() {
  const loadedPool = ingestFile(POOL_FILE, true);
  if (!loadedPool || nodes.size < 10) ingestFile(SEED_FILE, false);
}

function reloadFromDiskIfNewer() {
  try {
    const st = fs.statSync(POOL_FILE);
    if (st.mtimeMs > lastDiskMtime) ingestFile(POOL_FILE, true);
  } catch { /* ignore */ }
}

function save(outFile = POOL_FILE) {
  try {
    const o = {};
    for (const n of nodes.values()) {
      if (n.ok) {
        o[n.px] = { ms: n.ms, ts: n.ts || Date.now(), host: n.host || PROBE_HOST, verified: !!n.verified };
      }
    }
    fs.writeFileSync(outFile + '.tmp', JSON.stringify(o));
    fs.renameSync(outFile + '.tmp', outFile);
    if (outFile === POOL_FILE) {
      try { lastDiskMtime = fs.statSync(POOL_FILE).mtimeMs; } catch {}
    }
  } catch { /* ignore */ }
}

load();

function tlsOk(px, ms = 4500) {
  return connectTunnel(px, PROBE_HOST, 443, ms)
    .then((sock) => new Promise((resolve) => {
      let done = false;
      const fin = (v) => {
        if (done) return;
        done = true;
        clearTimeout(to);
        try { sock.destroy(); } catch {}
        resolve(v);
      };
      const to = setTimeout(() => fin(false), ms);
      const t = tls.connect({ socket: sock, servername: PROBE_HOST, rejectUnauthorized: false }, () => fin(true));
      t.on('error', () => fin(false));
    }))
    .catch(() => false);
}

let CANARY = process.env.P4U_CANARY || null;
function loadCanary() {
  try {
    const c = JSON.parse(fs.readFileSync('/tmp/p4u_canary.json', 'utf8'));
    if (c && c.u) {
      CANARY = c.u;
      if (!process.env.P4U_PX_HOST && c.h) PROBE_HOST = c.h;
    }
  } catch {}
}
loadCanary();

function setCanary(u) {
  if (!u || u === CANARY) return;
  CANARY = u;
  try { const h = new URL(u).host; if (h && !process.env.P4U_PX_HOST) PROBE_HOST = h; } catch {}
  try { fs.writeFileSync('/tmp/p4u_canary.json', JSON.stringify({ u, h: PROBE_HOST })); } catch {}
  console.log('[p4u-pool] canary -> ' + PROBE_HOST);
}

let SCANNING = false;
async function scan(opts = {}) {
  if (SCANNING) return 0;
  SCANNING = true;
  try { return await scanOnce(opts); } finally { SCANNING = false; }
}

async function scanOnce(opts = {}) {
  cycleAt = Date.now();
  loadCanary();
  const seen = new Set(nodes.keys());
  const cand = [];
  const fetchLists = [...LISTS.map((u) => ({ u, prefix: '' })), ...SOCKS5_LISTS.map((u) => ({ u, prefix: 'socks5://' }))];
  const rxIpPort = /\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/g;
  const rxTdPair = /((?:\d{1,3}\.){3}\d{1,3})\s*<\/td>\s*<td[^>]*>\s*(\d{2,5})\b/g;
  await Promise.all(fetchLists.map(async ({ u, prefix }) => {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(5000), headers: { 'user-agent': 'p4u-pool/2' } });
      const txt = await r.text();
      let m;
      rxIpPort.lastIndex = 0;
      while ((m = rxIpPort.exec(txt)) !== null) {
        const px = prefix + m[1] + ':' + m[2];
        if (!seen.has(px)) { seen.add(px); cand.push(px); }
      }
      if (txt.includes('<td')) {
        rxTdPair.lastIndex = 0;
        while ((m = rxTdPair.exec(txt)) !== null) {
          const p = Number(m[2]);
          if (p >= 20 && p <= 65535) {
            const px = prefix + m[1] + ':' + p;
            if (!seen.has(px)) { seen.add(px); cand.push(px); }
          }
        }
      }
    } catch {}
  }));

  cand.sort((a, b) => ((nodes.get(a) || {}).ts || 0) - ((nodes.get(b) || {}).ts || 0));
  const verifiedN = okNodes().filter((n) => n.verified).length;
  const isDaemon = !!opts.daemon;
  const stage1Cap = isDaemon
    ? (verifiedN < Math.min(35, GOAL) ? 2400 : (verifiedN < GOAL ? 1400 : 500))
    : (verifiedN < 20 ? 480 : 180);
  const batch = cand.slice(0, stage1Cap);
  const s1Workers = isDaemon ? Math.max(48, WORKERS) : 32;
  const s2Workers = isDaemon ? 20 : 12;

  // Stage 1: fast 1400ms TLS handshake pre-filter -> Stage 2: optional CANARY verification
  const liveQueue = [];
  let s1Done = false;
  const qWaiters = [];
  const wakeQ = () => { while (qWaiters.length) { const fn = qWaiters.shift(); if (fn) fn(); } };

  let i = 0;
  let tested = 0;
  const found = [];
  const stage1 = Promise.all(Array.from({ length: s1Workers }, async () => {
    while (i < batch.length) {
      const px = batch[i++];
      tested++;
      const t0 = Date.now();
      const ok = await tlsOk(px, Number(process.env.P4U_PX_CONN || 1450));
      if (ok) {
        liveQueue.push({ px, tlsMs: Date.now() - t0 });
        wakeQ();
      } else {
        const prev = nodes.get(px);
        if (prev) {
          prev.ts = Date.now();
          prev.ok = false;
          prev.fails = (prev.fails || 0) + 1;
        }
      }
    }
  })).finally(() => {
    s1Done = true;
    wakeQ();
  });

  const stage2 = Promise.all(Array.from({ length: s2Workers }, async () => {
    while (true) {
      const item = liveQueue.shift();
      if (item) {
        const { px, tlsMs } = item;
        const t0 = Date.now();
        let ok = true;
        if (CANARY) {
          try {
            const x = await proxyFetch(px, CANARY, {
              ms: Number(process.env.P4U_PX_GET || 5000),
              ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/147.0.0.0',
              headers: { referer: 'https://play4u.org/', origin: 'https://play4u.org', accept: '*/*' },
            });
            ok = x.status === 200 && /^\s*#EXTM3U/i.test((x.body || Buffer.alloc(0)).slice(0, 100).toString('utf8'));
          } catch {
            ok = false;
          }
        }
        const n = nodes.get(px) || { px, fails: 0, cool: 0, served: 0 };
        n.ts = Date.now();
        if (ok) {
          n.ok = true;
          n.host = PROBE_HOST;
          n.verified = !!CANARY;
          n.ms = CANARY ? (Date.now() - t0) : tlsMs;
          n.fails = 0;
          found.push(px);
        } else {
          n.ok = false;
          n.fails = (n.fails || 0) + 1;
        }
        nodes.set(px, n);
        continue;
      }
      if (s1Done) break;
      await new Promise((r) => qWaiters.push(r));
    }
  }));

  await Promise.all([stage1, stage2]);

  if (nodes.size > MAX_NODES) {
    const keep = [...nodes.values()]
      .filter((n) => n.verified || (n.ok && n.host === PROBE_HOST))
      .sort((a, b) => (b.verified ? 1 : 0) - (a.verified ? 1 : 0) || a.ms - b.ms)
      .slice(0, KEEP_NODES);
    nodes.clear();
    for (const n of keep) nodes.set(n.px, n);
  }
  save();
  console.log('[p4u-pool] scan: cand=' + cand.length + ' tested=' + tested + ' live=' + found.length + ' ok=' + okNodes().length);
  return found.length;
}

function okNodes(anyHost = false) {
  const now = Date.now();
  const all = [...nodes.values()].filter((n) => n.ok && (!n.cool || n.cool < now));
  const sameHost = all.filter((n) => n.host === PROBE_HOST);
  const out = (anyHost || sameHost.length >= 10) ? (anyHost ? all : sameHost) : all;
  return out.sort((a, b) =>
    (b.host === PROBE_HOST ? 1 : 0) - (a.host === PROBE_HOST ? 1 : 0)
    || (b.verified ? 1 : 0) - (a.verified ? 1 : 0)
    || a.ms - b.ms
    || (a.served || 0) - (b.served || 0)
  );
}

function proxyFetch(px, url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const targetHost = u.hostname;
    const targetPort = Number(u.port) || (isHttps ? 443 : 80);
    let done = false;
    let strm = null;
    const to = setTimeout(() => fin(new Error('timeout')), opts.ms || 8500);
    function fin(err, val) {
      if (done) return;
      done = true;
      clearTimeout(to);
      try { strm && strm.destroy(); } catch {}
      err ? reject(err) : resolve(val);
    }

    const phaseMs = Number(process.env.P4U_PX_PHASE || 4000);
    connectTunnel(px, targetHost, targetPort, phaseMs)
      .then((sock) => {
        if (done) { try { sock.destroy(); } catch {} return; }
        if (isHttps) {
          const t = tls.connect({ socket: sock, servername: targetHost, rejectUnauthorized: false }, () => {
            if (!done) send(t);
          });
          t.on('error', (e) => fin(e));
          strm = t;
        } else {
          strm = sock;
          send(sock);
        }
      })
      .catch((e) => fin(e));

    function send(s) {
      const SAFE = ['accept', 'accept-language', 'range', 'if-none-match', 'if-modified-since', 'referer', 'origin'];
      const extra = {};
      for (const k of Object.keys(opts.headers || {})) {
        if (SAFE.includes(String(k).toLowerCase())) extra[k] = opts.headers[k];
      }
      const headers = Object.assign({
        host: u.host,
        'user-agent': opts.ua || 'Mozilla/5.0',
        accept: '*/*',
        connection: 'close',
        'accept-encoding': 'identity',
      }, extra);
      let head = 'GET ' + (u.pathname + (u.search || '')) + ' HTTP/1.1\r\n';
      for (const k of Object.keys(headers)) if (headers[k] != null) head += k + ': ' + headers[k] + '\r\n';
      head += '\r\n';
      s.write(head);
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => {
        const raw = Buffer.concat(chunks);
        const idx = raw.indexOf('\r\n\r\n');
        if (idx < 0) return fin(new Error('bad-response'));
        const headTxt = raw.slice(0, idx).toString('latin1');
        const status = Number((headTxt.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1]) || 0;
        let body = raw.slice(idx + 4);
        if (/transfer-encoding:\s*chunked/i.test(headTxt)) {
          const out = [];
          let p = 0;
          while (p < body.length) {
            const nl = body.indexOf('\r\n', p);
            if (nl < 0) break;
            const sz = parseInt(body.slice(p, nl).toString('latin1'), 16);
            if (!sz || isNaN(sz)) break;
            out.push(body.slice(nl + 2, nl + 2 + sz));
            p = nl + 2 + sz + 2;
          }
          body = Buffer.concat(out);
        }
        const sniff = body.slice(0, 400).toString('latin1');
        const looksPl = /^\s*(#EXTM3U|<\?xml|<MPD)/i.test(sniff);
        const looksMedia = /^(\x00|\xff\xd8|\x89PNG|ID3|\x1a\x45\xdf\xa3|\x47)/.test(sniff) || /^\s*(\{|\[|<)/.test(sniff);
        const junk = /REMOTE_ADDR\s*=|REMOTE_PORT\s*=|^HTTP\/1\.[01] [45]\d\d|proxy (authentication|error)|<title>\s*(?:error|proxy)/i.test(sniff);
        if (junk || (!looksPl && !looksMedia && sniff.trim().length && /^[A-Z_]+\s*=/.test(sniff.trim()))) {
          return fin(new Error('proxy-junk'));
        }
        fin(null, { status, body, head: headTxt });
      });
      s.on('error', (e) => fin(e));
    }
  });
}

async function pfetch(url, opts = {}) {
  STATS.fetches++;
  reloadFromDiskIfNewer();
  const direct = async () => {
    STATS.direct++;
    const r = await fetch(url, {
      signal: AbortSignal.timeout(opts.ms || 9000),
      headers: Object.assign({ 'user-agent': opts.ua || 'Mozilla/5.0', accept: '*/*' }, opts.headers || {}),
    });
    const body = Buffer.from(await r.arrayBuffer());
    return { status: r.status, body, via: 'direct' };
  };
  if (!ENABLED || !okNodes().length) return opts.noDirect ? { status: 0, body: null, via: 'no-proxy' } : direct();
  const avoid = opts.avoid ? (opts.avoid instanceof Set ? opts.avoid : new Set(opts.avoid)) : null;
  const host = hostOfUrl(url);
  const allOk = okNodes();
  const hostOk = allOk.filter((n) => (!avoid || !avoid.has(n.px)) && !isHostCooled(host, n.px));
  const list = (hostOk.length ? hostOk : allOk.filter((n) => !avoid || !avoid.has(n.px))).slice(0, 24);
  if (!list.length) return opts.noDirect ? { status: 0, body: null, via: 'no-proxy' } : direct();

  const hedgeWidth = Math.max(1, Math.min(3, Number(opts.hedges || 3)));
  const maxTries = Math.min(6, list.length);
  const startOffset = (rr++) % list.length;
  const picked = [];
  for (let k = 0; k < maxTries; k++) picked.push(list[(startOffset + k) % list.length]);
  const perTryMs = Math.max(1500, Math.min(opts.ms || 6500, 4800));

  for (let i = 0; i < picked.length; i += hedgeWidth) {
    const batch = picked.slice(i, i + hedgeWidth);
    try {
      const winner = await Promise.any(batch.map(async (n) => {
        try {
          const r = await proxyFetch(n.px, url, { ms: perTryMs, ua: opts.ua, headers: opts.headers });
          if (r.status === 403 || r.status === 429 || r.status === 407) {
            if (host) coolHostPx(host, n.px, COOL_MS);
            else n.cool = Date.now() + COOL_MS;
            n.fails = (n.fails || 0) + 1;
            throw new Error(`http-${r.status}`);
          }
          if (r.status === 0 || r.status >= 500 || !r.body || !r.body.length) {
            n.fails = (n.fails || 0) + 1;
            throw new Error(`bad-${r.status}`);
          }
          n.served = (n.served || 0) + 1;
          n.fails = 0;
          STATS.viaProxy++;
          return Object.assign(r, { via: n.px });
        } catch (err) {
          n.fails = (n.fails || 0) + 1;
          if (n.fails >= 3) n.cool = Date.now() + COOL_MS;
          STATS.fails++;
          throw err;
        }
      }));
      return winner;
    } catch { /* next hedged batch */ }
  }
  return opts.noDirect ? { status: 0, body: null, via: 'no-proxy' } : direct();
}

const VALID = (b) => {
  if (!b || !b.length) return false;
  const h = b.slice(0, 240).toString('utf8');
  if (/^\s*(#EXTM3U|<\?xml|<MPD)/i.test(h)) return true;
  if (/^\s*[A-Z_]{4,}\s*=/m.test(h) || /<html|REMOTE_ADDR\s*=/i.test(h)) return false;
  return true;
};

async function praise(url, opts = {}) {
  STATS.fetches++;
  reloadFromDiskIfNewer();
  const cand = okNodes().filter((n) => !opts.avoid || !opts.avoid.has(n.px));
  const vlist = cand.filter((n) => n.verified);
  const pool = opts.verifiedOnly ? vlist.slice(0, 3) : vlist.slice(0, 3).concat(cand.filter((n) => !n.verified).slice(0, 1));
  if (!pool.length) return opts.noDirect ? { status: 0, body: null, via: 'no-proxy' } : NULLDIRECT(url, opts);
  const tries = pool.slice(0, 3).map((n) =>
    proxyFetch(n.px, url, { ms: opts.ms || 8500, ua: opts.ua, headers: opts.headers })
      .then((r) => ({ r, n }))
      .catch(() => null)
  );
  const proxyRace = Promise.race(tries.map((p) => p.then((v) => (v && v.r.status === 200 && VALID(v.r.body) ? v : Promise.reject(0)))));
  const hedge = Number(opts.hedge || 1800);
  const directRace = new Promise((res, rej) => setTimeout(() => {
    NULLDIRECT(url, opts).then((v) => (v && v.status === 200 && VALID(v.body) ? res({ r: v, n: { px: 'direct', ms: 0 } }) : rej(0))).catch(() => rej(0));
  }, hedge));
  const res = await Promise.race([proxyRace, directRace]);
  return { status: res.r.status, body: res.r.body, via: res.n.px };
}

function NULLDIRECT(url, opts) {
  STATS.direct++;
  return fetch(url, {
    signal: AbortSignal.timeout(opts.ms || 9000),
    headers: Object.assign({ 'user-agent': opts.ua || 'Mozilla/5.0', accept: '*/*' }, opts.headers || {}),
  })
    .then(async (r) => ({ status: r.status, body: Buffer.from(await r.arrayBuffer()), via: 'direct' }))
    .catch(() => ({ status: 0, body: null, via: 'direct' }));
}

function pstream(px, url, opts, onHead, onData, onEnd, onFail) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const targetPort = Number(u.port) || (isHttps ? 443 : 80);
  const method = String((opts && opts.method) || 'GET').toUpperCase();
  const reqHeaders = (opts && opts.headers) || {};
  const hasRange = !!(reqHeaders.range || reqHeaders.Range);
  let sock = null;
  let tlsSock = null;
  let done = false;
  let headDone = false;
  let gotBody = false;
  let status = 0;
  let bodyBuf = Buffer.alloc(0);
  let headTo = null;
  let idleTo = null;

  const resetIdle = () => {
    clearTimeout(idleTo);
    idleTo = setTimeout(() => fin(new Error('idle-timeout')), (opts && opts.idleMs) || 20000);
  };
  function clearTimers() { clearTimeout(headTo); clearTimeout(idleTo); }
  function abort() {
    if (done) return;
    done = true;
    clearTimers();
    try { tlsSock && tlsSock.destroy(); } catch {}
    try { sock && sock.destroy(); } catch {}
  }
  function fin(err) {
    if (done) return;
    done = true;
    clearTimers();
    try { tlsSock && tlsSock.destroy(); } catch {}
    try { sock && sock.destroy(); } catch {}
    err ? onFail(err) : onEnd();
  }
  function handle(d) {
    if (done) return;
    if (headDone) {
      if (d && d.length) { gotBody = true; clearTimeout(headTo); resetIdle(); onData(d); }
      return;
    }
    bodyBuf = Buffer.concat([bodyBuf, d]);
    const idx = bodyBuf.indexOf('\r\n\r\n');
    if (idx < 0) { if (bodyBuf.length > 65536) fin(new Error('bad-head')); return; }
    const headTxt = bodyBuf.slice(0, idx).toString('latin1');
    status = Number((headTxt.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1]) || 0;
    const rest = bodyBuf.slice(idx + 4);
    bodyBuf = Buffer.alloc(0);
    if (status !== 200 && status !== 206 && status !== 416) return fin(new Error('status-' + status));
    if (hasRange && method === 'GET' && status === 200) return fin(new Error('range-ignored-200'));
    if (method !== 'HEAD' && /transfer-encoding:\s*chunked/i.test(headTxt)) return fin(new Error('chunked-unsupported'));
    headDone = true;
    onHead(status, headTxt);
    if (method === 'HEAD') return fin(null);
    if (rest.length) { gotBody = true; clearTimeout(headTo); resetIdle(); onData(rest); }
    else resetIdle();
  }

  connectTunnel(px, u.hostname, targetPort, Number(process.env.P4U_PX_PHASE || 5000))
    .then((s) => {
      if (done) { try { s.destroy(); } catch {} return; }
      sock = s;
      sock.on('error', (e) => fin(e));
      headTo = setTimeout(() => fin(new Error(gotBody ? 'idle-timeout' : 'head-timeout')), (opts && opts.headMs) || 8000);
      const writeReq = (strm) => {
        const H = Object.assign({
          host: u.host,
          'user-agent': (opts && opts.ua) || 'Mozilla/5.0',
          accept: '*/*',
          connection: 'close',
          'accept-encoding': 'identity',
        }, reqHeaders);
        let head = method + ' ' + (u.pathname + (u.search || '')) + ' HTTP/1.1\r\n';
        for (const k of Object.keys(H)) if (H[k] != null) head += k + ': ' + H[k] + '\r\n';
        strm.write(head + '\r\n');
      };
      if (isHttps) {
        const t = tlsSock = tls.connect({ socket: sock, servername: u.hostname, rejectUnauthorized: false }, () => writeReq(t));
        t.on('error', (e) => fin(e));
        t.on('data', handle);
        t.on('end', () => fin(null));
        t.on('close', () => fin(null));
      } else {
        writeReq(sock);
        sock.on('data', handle);
        sock.on('end', () => fin(null));
        sock.on('close', () => fin(null));
      }
    })
    .catch((e) => fin(e));

  return { abort };
}

function getDaemonPid() {
  try {
    const pid = Number(String(fs.readFileSync(DAEMON_PID_FILE, 'utf8')).trim());
    if (pid > 1) {
      process.kill(pid, 0);
      return pid;
    }
  } catch {}
  return 0;
}

function spawnDaemon() {
  if (String(process.env.P4U_DAEMON || '1') === '0') return 0;
  const existing = getDaemonPid();
  if (existing) return existing;
  try {
    const child = spawn(process.execPath, ['--max-old-space-size=192', path.join(__dirname, 'p4u-pool-daemon.js')], {
      cwd: __dirname,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    return child.pid || 0;
  } catch {
    return 0;
  }
}

function start() {
  if (!ENABLED) { console.log('[p4u-pool] disabled (ATL_PROXY=0)'); return; }
  load();
  loadCanary();
  if (!daemonStarted) {
    daemonStarted = true;
    spawnDaemon();
  }
  const reloadTick = () => {
    reloadFromDiskIfNewer();
    if (!getDaemonPid() && String(process.env.P4U_DAEMON || '1') !== '0') spawnDaemon();
  };
  const rt = setInterval(reloadTick, 12000);
  if (rt.unref) rt.unref();

  // Lean in-process fallback when daemon hasn't populated FRESH verified nodes yet
  const freshVerifiedCount = () => {
    const cut = Date.now() - 1800000;
    return okNodes().filter((n) => n.verified && (n.ts || 0) > cut).length;
  };
  const tick = async () => {
    try {
      reloadFromDiskIfNewer();
      if (freshVerifiedCount() < 15) {
        await scan({ daemon: false });
      }
    } catch (e) {
      console.error('[p4u-pool] scan-err ' + (e && e.message));
    }
    const behind = freshVerifiedCount() < 15;
    const wait = behind ? 20000 : CYCLE_MS;
    const t = setTimeout(tick, wait);
    if (t.unref) t.unref();
  };
  const initT = setTimeout(tick, 2500);
  if (initT.unref) initT.unref();
  console.log('[p4u-pool] started — nodes=' + nodes.size + ' goal=' + GOAL + ' workers=' + WORKERS);
}

function stats() {
  reloadFromDiskIfNewer();
  const ok = okNodes();
  const latestAt = Math.max(cycleAt || 0, lastDiskMtime || 0);
  return {
    enabled: ENABLED,
    nodes: nodes.size,
    ok: ok.length,
    goal: GOAL,
    verified: ok.filter((n) => n.verified).length,
    daemonPid: getDaemonPid(),
    top: ok.slice(0, 6).map((n) => ({ px: n.px, ms: n.ms, served: n.served || 0, v: !!n.verified })),
    fetches: STATS.fetches,
    viaProxy: STATS.viaProxy,
    direct: STATS.direct,
    fails: STATS.fails,
    lastCycle: latestAt ? Math.round((Date.now() - latestAt) / 1000) + 's ago' : 'daemon',
  };
}

module.exports = {
  pfetch, praise, pstream, start, stats, okNodes, scan, proxyFetch, STATS, setCanary, VALID, GOAL, WORKERS,
  get PROBE_HOST() { return PROBE_HOST; },
};
