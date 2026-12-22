'use strict';
/* p4u-source.js — ★ v2.4: **Play4u (play4u.org)** — আলাদা টার্গেট, Play4u
 *
 * প্রমাণ (curl + পেজ-পার্স):
 *   GET https://play4u.org/watch/tt0770828                → 200, ভেতরে window.__PA_PLAY__ {...}
 *   __PA_PLAY__.streams[].m3u8_url = "pa!~<XOR(base64url(আসল url), SEAL_KEY)>"
 *   SEAL_KEY = window.__PA_SEAL_KEY__ = "pa4u-stream-seal-v1"
 *   unseal → https://furiosamedia.vip/range/….html   (মাস্টার)
 *   ⚠ ওই হোস্ট **referer=https://play4u.org/** ছাড়া 302 করে ⇒ সব কিছু আমাদের /t/ রিলে দিয়ে
 *     যাবে (আর রিলে নিজেই **প্রক্সি-পুল প্রথমে** ব্যবহার করবে — সার্ভারের ডেটাসেন্টার IP-তে
 *     সাইট/সিডিএন ব্লক করে: "if you are using warp or vpn please disable it")।
 *   মাস্টার-প্লেলিস্টে ৪টি ভ্যারিয়েন্ট: 1080p, 1080p_hevc, 720p, 360p
 *   ⇒ প্রতি ভ্যারিয়েন্টের আলাদা কার্ড (ইউজার ম্যানুয়ালি কোয়ালিটি বাছতে চান, অটো নয়)।
 *   সিরিজ: /series/<imdb>                  → সিজন-চিপ /series/<imdb>/s-05/ep-01
 *          /series/<imdb>/s-05/ep-10       → ওই এপিসোডের __PA_PLAY__
 */
const vm = require('node:vm');
const webCrypto = require('node:crypto').webcrypto;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const HOST = 'https://play4u.org';
const REF = HOST + '/';
const SEAL = 'pa4u-stream-seal-v1';
const TMDB_KEY = process.env.TMDB_KEY || '1865f43a0549ca50d341dd9ab8b29f49';
const POOL = (() => { try { return require('./p4u-pool'); } catch (e) { return null; } })();

async function unlockPlayFromHtml(html, pageUrl = HOST + '/watch') {
  const sHtml = String(html || '');
  const scripts = [];
  const re = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(sHtml)) !== null) {
    if (m[1] && m[1].trim()) scripts.push(m[1]);
  }
  const playSc = scripts.find(s => s.includes('__PA_PLAY__'));
  const unlockSc = scripts.find(s => s !== playSc && (s.includes('DisableDevtool') || (s.length > 20000 && (s.includes('__PA_') || s.includes('window')))));
  if (!playSc) return null;
  let u;
  try { u = new URL(pageUrl); } catch { u = new URL(HOST + '/watch'); }
  const timers = [];
  const win = {
    location: { href: u.href, origin: u.origin, hostname: u.hostname, protocol: u.protocol, pathname: u.pathname, search: u.search || '' },
    navigator: { userAgent: UA, platform: 'Win32' },
    document: {
      location: null,
      referrer: REF,
      cookie: '',
      readyState: 'complete',
      body: { classList: { contains: () => false }, innerHTML: '' },
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(() => { try { if (typeof fn === 'function') fn(...args); } catch {} }, Math.min(200, Number(ms) || 0));
      timers.push(t);
      return t;
    },
    setInterval: () => 0,
    clearTimeout,
    clearInterval() {},
    atob: s => Buffer.from(String(s || ''), 'base64').toString('latin1'),
    btoa: s => Buffer.from(String(s || ''), 'latin1').toString('base64'),
    crypto: webCrypto,
    TextEncoder, TextDecoder, URL, URLSearchParams, Uint8Array, ArrayBuffer, DataView,
    JSON, Math, Object, Array, String, Number, Boolean, RegExp, Date, Error, TypeError, RangeError,
    parseInt, parseFloat, isNaN, isFinite, decodeURIComponent, encodeURIComponent, Promise,
  };
  win.window = win; win.self = win; win.top = win; win.globalThis = win; win.document.location = win.location;
  try {
    const ctx = vm.createContext(win);
    vm.runInContext(playSc, ctx, { timeout: 900 });
    if (unlockSc) {
      vm.runInContext(unlockSc, ctx, { timeout: 1200 });
      for (let i = 0; i < 6; i++) {
        const st = ctx.window.__PA_PLAY__ && ctx.window.__PA_PLAY__.streams;
        if (Array.isArray(st) && st.some(x => x && x.m3u8_url)) break;
        await new Promise(r => setTimeout(r, 40));
      }
      if (typeof ctx.window.__PA_UNLOCK__ === 'function') {
        const cur = ctx.window.__PA_PLAY__ && ctx.window.__PA_PLAY__.streams;
        if (!Array.isArray(cur) || !cur.some(x => x && x.m3u8_url)) {
          try { await Promise.resolve(ctx.window.__PA_UNLOCK__(ctx.window.__PA_PLAY__)); } catch {}
        }
      }
    }
    return ctx.window.__PA_PLAY__ || null;
  } catch {
    return null;
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}

/* ── সিল (XOR + base64url) ─────────────────────────────────────────── */
function unseal(s) {
  try {
    const t = String(s || '');
    if (!t.startsWith('pa!~')) return t;
    const b = Buffer.from(t.slice(4).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const out = Buffer.alloc(b.length);
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ SEAL.charCodeAt(i % SEAL.length);
    return out.toString('utf8');
  } catch (e) { return ''; }
}
function seal(s) {
  const b = Buffer.from(String(s || ''), 'utf8');
  const out = Buffer.alloc(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b[i] ^ SEAL.charCodeAt(i % SEAL.length);
  return 'pa!~' + out.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ── HTTP: **প্রক্সি-পুল আগে**, না থাকলে ডাইরেক্ট (ইউজারের নির্দেশ) ── */
async function get(url, { ms = 9000, proxyFirst = true } = {}) {
  const H = { 'user-agent': UA, referer: REF, origin: HOST, accept: 'text/html,application/xhtml+xml,*/*' };
  const verN = proxyFirst && POOL && POOL.okNodes ? POOL.okNodes().filter(n => n.verified).length : 0;
  if (verN > 0) {
    try {
      const pr = await POOL.pfetch(url, { ms, ua: UA, headers: H });
      if (pr.status === 200 && pr.body && pr.body.length) return { code: 200, txt: pr.body.toString('utf8'), via: pr.via || 'proxy' };
    } catch (e) { }
  }
  try {
    const r = await fetch(url, { headers: H, signal: AbortSignal.timeout(ms), redirect: 'follow' });
    return { code: r.status, txt: await r.text(), via: 'direct' };
  } catch (e) { return { code: 0, txt: '', err: String(e.message || e) }; }
}

/* ── প্লেলিস্ট-টেক্সট: পুল-ফার্স্ট, ব্যর্থ/জাঙ্ক হলে ডাইরেক্ট ── */
async function fetchText(url, { ms = 10000, ref, origin } = {}) {
  const H = { 'user-agent': UA, referer: ref || REF, origin: origin || HOST, accept: '*/*' };
  const good = t => /^\s*(#EXTM3U|<\?xml|<MPD)/i.test(String(t || '').slice(0, 200));
  if (POOL && POOL.stats && POOL.stats().ok > 0) {
    try {
      const pr = await POOL.pfetch(url, { ms, ua: UA, headers: H, noDirect: true });
      if (pr.status === 200 && pr.body) { const t = pr.body.toString('utf8'); if (good(t)) return { code: 200, txt: t, via: pr.via }; }
    } catch (e) { }
  }
  try {
    const r = await fetch(url, { headers: H, redirect: 'follow', signal: AbortSignal.timeout(ms) });
    const t = await r.text();
    return { code: good(t) ? 200 : (r.status || 0), txt: t, via: 'direct' };
  } catch (e) { return { code: 0, txt: '', via: 'direct', err: String(e.message || e) }; }
}

/* মাস্টার → ভ্যারিয়েন্ট ম্যাপিং ক্যাশ (প্রতি সেগমেন্ট-রিকোয়েস্টে মাস্টার টানা বন্ধ) */
const VMAP = new Map();
async function variantOf(master, pick, opts = {}) {
  const hit = VMAP.get(master);
  let list = hit && Date.now() - hit.at < 600000 ? hit.list : null;
  if (!list) {
    const r = await fetchText(master, opts);
    list = r.code === 200 ? parseVariants(r.txt) : [];
    if (list.length) {
      if (VMAP.size >= 300) VMAP.delete(VMAP.keys().next().value);
      VMAP.set(master, { at: Date.now(), list });
    }
  }
  if (!list.length) return null;
  return list.find(v => v.label === pick) || list.find(v => (v.label || '').includes(pick)) || list[0];
}

/* ── __PA_PLAY__ JSON বের করা (brace ಮ್ಯাচিং, regex নয়) ── */
function grabPlay(html) {
  const i = html.indexOf('__PA_PLAY__');
  if (i < 0) return null;
  const s = html.indexOf('{', i);
  if (s < 0) return null;
  let d = 0, inStr = false, esc = false;
  for (let k = s; k < html.length; k++) {
    const c = html[k];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') d++; else if (c === '}') { d--; if (!d) { try { return JSON.parse(html.slice(s, k + 1)); } catch (e) { return null; } } }
  }
  return null;
}

/* ★ v3.4: বছর — সিরিজ-পাতায় release_date থাকে না ⇒ TMDB থেকে (ভিডির কার্ডেও বছর আছে) */
const YC = new Map();
async function yearOf(id, type, fallback) {
  if (fallback) return fallback;
  const k = type + ':' + id;
  if (YC.has(k)) return YC.get(k);
  try {
    const kind = (type === 'tv' || type === 'series') ? 'tv' : 'movie';
    /* imdb-id থাকলে TMDB find দিয়ে বছর */
    const f = `https://api.themoviedb.org/3/find/${id}?external_source=imdb_id&language=en-US&api_key=${TMDB_KEY}`;
    const r = await fetch(f, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4500) });
    const j = await r.json();
    const arr = (kind === 'tv' ? (j.tv_results || []) : (j.movie_results || []));
    const d = arr[0] ? String(arr[0].first_air_date || arr[0].release_date || '') : '';
    const y = d.slice(0, 4);
    if (y) {
      if (YC.size >= 500) YC.delete(YC.keys().next().value);
      YC.set(k, y);
    }
    return y;
  } catch (e) { return ''; }
}

/* ── tmdb → imdb (play4u-এর রুট imdb-ভিত্তিক) ── */
async function toImdb(id, type) {
  const s = String(id || '');
  if (/^tt\d+$/i.test(s)) return s.toLowerCase();
  try {
    const k = type === 'tv' || type === 'series' ? 'tv' : 'movie';
    const u = `https://api.themoviedb.org/3/${k}/${s.replace(/^tmdb/i, '')}/external_ids?api_key=${TMDB_KEY}`;
    const r = await fetch(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    return j && j.imdb_id ? j.imdb_id : null;
  } catch (e) { return null; }
}

const pad = n => String(Math.max(1, Number(n) || 1)).padStart(2, '0');

/* ── মাস্টার-প্লেলিস্টের ভ্যারিয়েন্ট তালিকা ── */
/* ★ v3.2: height → স্ট্যান্ডার্ড লেবেল। ক্যাচ: 1280x720 = 720p (আগে >=700 ধরে 1080 হয়ে যেত) */
function qLabel(h, w) {
  /* ★★ v3.2: লেবেল **প্রস্থ (width)** থেকে — কারণ 1920x800 মানে ১০৮০p কনটেন্ট (সিনেমাস্কোপ),
     শুধু height দিলে ৭২০ দেখাত (ইউজারের অভিযোগ: "720p এর ও 1080p show করতেছে")। */
  const W = Number(w) || 0, H = Number(h) || 0;
  const n = W || H;
  if (!n) return '';
  if (W) {
    if (W >= 3400) return '2160';
    if (W >= 1700) return '1080';
    if (W >= 1100) return '720';
    if (W >= 800) return '480';
    if (W >= 600) return '360';
    return '240';
  }
  if (H >= 2000) return '2160';
  if (H >= 900) return '1080';
  if (H >= 650) return '720';
  if (H >= 450) return '480';
  if (H >= 330) return '360';
  return '240';
}
function vLabel(v) {
  const l = String((v && v.label) || '');
  if (/hevc|hvc1|hev1/i.test(l)) return 'HEVC';
  if (/avc|h264/i.test(l)) return 'H.264';
  return l;
}
function parseVariants(txt) {
  const out = [];
  const lines = txt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(L)) continue;
    const res = (L.match(/RESOLUTION=(\d+)x(\d+)/i) || []);
    const w = res[1] ? Number(res[1]) : 0;
    const h = res[2] ? Number(res[2]) : 0;
    const id = (L.match(/STABLE-VARIANT-ID="([^"]+)"/i) || [])[1] || (h ? h + 'p' : '');
    const codecs = (L.match(/CODECS="([^"]+)"/i) || [])[1] || '';
    const bw = Number((L.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
    let uri = '';
    for (let k = i + 1; k < lines.length && k < i + 6; k++) {
      const t = lines[k].trim();
      if (!t) continue;
      if (t[0] !== '#') { uri = t; break; }
    }
    if (!uri) continue;
    out.push({ label: id || (w ? w + 'x' + h : 'AUTO'), height: h, width: w, codecs, bw, uri });
  }
  /* একই উচ্চতায় HEVC থাকলে সেটি আলাদা কার্ড (ছোট সাইজ) — সব রাখি, ইউজার বাছবে */
  return out;
}

/* ── মূল: স্ট্রিম তালিকা ──────────────────────────────────────────── */
async function resolve(o) {
  const meta = o && o.meta ? o.meta : null;
  const imdb = (meta && meta.imdbId) ? meta.imdbId : await toImdb(o.id, o.type);
  if (!imdb) return { streams: [], note: 'no-imdb' };
  let pageUrl;
  if (o.type === 'tv' || o.type === 'series') pageUrl = `${HOST}/series/${imdb}/s-${pad(o.season)}/ep-${pad(o.episode)}`;
  else pageUrl = `${HOST}/watch/${imdb}`;
  let pg = await get(pageUrl, { ms: 4200, proxyFirst: false }); /* পেজ = ডাইরেক্ট (দ্রুত), ব্লক/টাইমআউটে পুল */
  if (pg.code !== 200 && pg.code !== 404) {
    pg = await get(pageUrl, { ms: 3800, proxyFirst: true });
  }
  if (pg.code !== 200) return { streams: [], note: 'page-' + pg.code, url: pageUrl };
  let play = grabPlay(pg.txt);
  if (play && Array.isArray(play.streams) && play.streams.some(s => !s.m3u8_url)) {
    const unlocked = await unlockPlayFromHtml(pg.txt, pageUrl);
    if (unlocked && Array.isArray(unlocked.streams) && unlocked.streams.some(s => s && s.m3u8_url)) play = unlocked;
  }
  if (!play || !Array.isArray(play.streams) || !play.streams.length) return { streams: [], note: 'no-streams', url: pageUrl };

  const item = play.item || play.movie || {};
  /* সিরিজে card-এ দেখানো হবে: show_title + (movie হলে movie title) */
  const showTitle = item.show_title || '';
  const title = (o.type === 'tv' || o.type === 'series') ? (showTitle || item.title || (meta && meta.title) || '') : (item.title || (meta && meta.title) || '');
  const epTitle = item.episode_title || (meta && meta.epTitle) || '';
  const year = String(item.release_date || item.air_date || (meta && meta.year) || '').slice(0, 4);
  const seen = new Set();
  const verN = (POOL && POOL.okNodes) ? POOL.okNodes().filter(n => n.verified).length : 0;

  const uniqueStreams = [];
  for (const st of play.streams) {
    const master = unseal(st.m3u8_url);
    if (!/^https?:/i.test(master)) continue;
    if (seen.has(master)) continue;
    seen.add(master);
    uniqueStreams.push({ st, master });
  }

  const fetchMasterQuick = async (master) => {
    const isOk = (r) => r && r.code === 200 && /#EXTM3U/i.test(String(r.txt || '').slice(0, 200));
    if (verN <= 0) {
      const r = await get(master, { ms: 2600, proxyFirst: false });
      return isOk(r) ? r : null;
    }
    const pProxy = get(master, { ms: 2800, proxyFirst: true }).then((r) => (isOk(r) ? r : null));
    const pDirect = new Promise((resolveDirect) => {
      const t = setTimeout(async () => {
        const r = await get(master, { ms: 2400, proxyFirst: false });
        resolveDirect(isOk(r) ? r : null);
      }, 450);
      if (t.unref) t.unref();
    });
    const first = await Promise.race([
      pProxy.then((v) => v || Promise.reject(0)),
      pDirect.then((v) => v || Promise.reject(0)),
    ]).catch(async () => {
      const [a, b] = await Promise.all([pProxy, pDirect]);
      return a || b || null;
    });
    return first;
  };

  const [resolvedCards, yr] = await Promise.all([
    Promise.all(uniqueStreams.map(async ({ st, master }) => {
      const langs = (st.languages || []).map(x => x.name || x.code).filter(Boolean);
      const quals = (st.qualities || []).map(x => x.label).filter(Boolean);
      const mpRes = await fetchMasterQuick(master);
      const vars = mpRes ? parseVariants(mpRes.txt) : [];
      const attrOf = (ln, key) => ((ln.match(new RegExp(key + '="([^"]*)"', 'i')) || [])[1] || '');
      const auds = [];
      const subs = [];
      if (mpRes && mpRes.code === 200) {
        for (const rawLn of mpRes.txt.split('\n')) {
          const ln = rawLn.trim();
          if (!/^#EXT-X-MEDIA:/i.test(ln)) continue;
          if (/TYPE=AUDIO/i.test(ln)) {
            const name = attrOf(ln, 'NAME');
            const lang = attrOf(ln, 'LANGUAGE');
            const def = /DEFAULT=YES/i.test(ln);
            if (name) auds.push({ name, lang, def });
          } else if (/TYPE=SUBTITLES/i.test(ln)) {
            const name = attrOf(ln, 'NAME');
            const lang = attrOf(ln, 'LANGUAGE');
            const uri = attrOf(ln, 'URI');
            if (uri) {
              try { subs.push({ lang, name, uri: new URL(uri, master).toString() }); } catch (e) {}
            }
          }
        }
      }
      const audDef = (auds.find(a => a.def) || auds[0] || {}).name || '';
      const names = auds.map(a => String(a.name || '').replace(/\s*\(.*\)$/, '').trim()).filter(Boolean);
      const uniq = names.filter((x, i, a) => a.indexOf(x) === i);
      const audN = uniq.length > 2 ? 'Multi' : (uniq.length ? uniq.join('/') : (audDef || 'Original Audio'));
      if (!vars.length) {
        return { server: 'Play4u', label: audN, lang: audN, audio: audN, audioList: uniq, url: master, kind: 'hls', quality: quals.slice(-1)[0] || '', subs, variants: [] };
      }
      const qRank = (v) => {
        const q = Number(qLabel(v.height, v.width)) || 0;
        return q * 100000000 + (Number(v.bw) || 0);
      };
      const topVar = vars.slice().sort((a, b) => qRank(b) - qRank(a))[0];
      const maxQ = qLabel(topVar.height, topVar.width) || (quals.slice(-1)[0] || 'Auto');
      return {
        server: 'Play4u',
        label: audN, lang: audN, audio: audN,
        audioList: uniq,
        url: master,
        pick: '',
        ql: maxQ,
        kind: 'hls',
        quality: maxQ,
        codec: '',
        tag: '',
        subs,
        audioTracks: auds.map(a => a.name),
        variants: vars.map(x => ({ q: qLabel(x.height, x.width), codec: vLabel(x), uri: x.uri })),
      };
    })),
    yearOf(imdb, o.type, year),
  ]);
  return { streams: resolvedCards.filter(Boolean), title, year: yr || year, epTitle, url: pageUrl, via: pg.via };
}

module.exports = { resolve, unseal, seal, parseVariants, grabPlay, get, fetchText, variantOf, qLabel, vLabel, HOST, REF, UA, SEAL };
