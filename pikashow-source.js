'use strict';
/* pikashow-source.js — PikaShow (manoda.co) provider for nexa-play4u-addon
 * Signed HMAC-SHA256 catalog + Layer A XOR decode + Layer B multi-server/multi-audio
 * HLS & MP4 resolver (Server2/3 getm3u8 + Server1 HDVBPlayer/p3 POST /playlist),
 * with p4u-pool proxy-pool failover and bounded Stremio deadlines.
 */

const crypto = require('crypto');

const API_BASE = (process.env.PS_API_BASE || 'https://manoda.co').replace(/\/+$/, '');
const API_KEY = process.env.PS_API_KEY || 'picashow-api-secret-key';
const API_UA = 'Pikashow/2611111 (Linux; Android 13; Pixel 7) okhttp/4.12.0';
const PAGE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const REQ_WITH = 'com.offshore.raichu';
const REF = 'https://pikashow.app/';
const XOR_KEY = [12425, 12327];

const POOL = (() => { try { return require('./p4u-pool'); } catch (_) { return null; } })();

const CATALOG_TTL_MS = 30 * 60 * 1000;
const RESULT_TTL_MS = 10 * 60 * 1000;

const CATALOG_CACHE = {
  movies: [],     // normalized bollywood + hollywood records
  series: [],     // normalized series records
  byImdb: new Map(),
  byTitle: new Map(),
  at: 0,
  inflight: null,
};

const RC = new Map();

function signHeaders(method, pathWithQuery, body = '') {
  const ts = Math.floor(Date.now() / 1000).toString();
  const bh = crypto.createHash('sha256').update(body).digest('hex');
  const sig = crypto
    .createHmac('sha256', API_KEY)
    .update(`${method.toUpperCase()}\n${pathWithQuery}\n${ts}\n${bh}`)
    .digest('hex');
  return {
    'X-API-Key': API_KEY,
    'X-Timestamp': ts,
    'X-Signature': sig,
    'User-Agent': API_UA,
    Accept: 'application/json',
  };
}

function xorDecode(str) {
  const s = String(str || '');
  if (!s) return '';
  let out = '';
  for (let i = 0; i < s.length; i++) {
    out += String.fromCharCode(s.charCodeAt(i) ^ XOR_KEY[i % 2]);
  }
  return out;
}

function parseLayerAServers(item) {
  const out = [];
  const seen = new Set();
  const push = (label, url) => {
    for (const part of String(url || '').split('\x24')) {
      let u = part.trim();
      if (!/^https?:\/\//i.test(u)) continue;
      if (/^https?:\/\/tndbimages\.cc\/getm3u8\//i.test(u)) {
        u = u.replace(/^https?:\/\/tndbimages\.cc/i, 'https://malenkihuj.site');
      }
      if (/^https?:\/\/(?:loffe414wil\.com|awsindstream\.com)\//i.test(u)) continue;
      if (seen.has(u)) continue;
      seen.add(u);
      out.push({ label: String(label || 'Server').trim(), url: u });
    }
  };

  if (Array.isArray(item && item.clientUrls)) {
    for (const c of item.clientUrls) {
      if (c && c.url) push(c.label || c.name || c.title || 'Server', c.url);
    }
  }
  const enc = (item && (item.encUrl || item.encU)) || '';
  if (enc) {
    const dec = xorDecode(enc);
    const urls = dec.match(/https?:\/\/[^\s"'<>]+/g) || [];
    for (let i = 0; i < urls.length; i++) {
      push(i === 0 && !out.length ? 'Server1' : 'Server' + (out.length + 1), urls[i]);
    }
  }
  if (item && item.url) push('Direct', item.url);
  return out;
}

function normTitle(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/\b(?:hindi|english|tamil|telugu|malayalam|kannada|bengali|bangla|dual audio|multi audio|dubbed|subbed|hd|4k|1080p|720p)\b/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanDisplayTitle(t) {
  return String(t || '')
    .replace(/\s*\((?:19|20)\d{2}\)\s*$/g, '')
    .trim();
}

function extractImdb(str) {
  const m = /\b(tt\d{6,10})\b/i.exec(String(str || ''));
  return m ? m[1].toLowerCase() : '';
}

function parseYear(v) {
  const m = /(?:19|20)\d{2}/.exec(String(v || ''));
  return m ? parseInt(m[0], 10) : 0;
}

function indexEntry(bucket, entry) {
  if (entry.imdb) {
    if (!CATALOG_CACHE.byImdb.has(entry.imdb)) CATALOG_CACHE.byImdb.set(entry.imdb, []);
    CATALOG_CACHE.byImdb.get(entry.imdb).push(entry);
  }
  const nt = entry.norm;
  if (nt) {
    if (!CATALOG_CACHE.byTitle.has(nt)) CATALOG_CACHE.byTitle.set(nt, []);
    CATALOG_CACHE.byTitle.get(nt).push(entry);
  }
  bucket.push(entry);
}

async function poolRaceGet(url, headers, timeoutMs, acceptFn) {
  if (!POOL || typeof POOL.okNodes !== 'function' || typeof POOL.proxyFetch !== 'function') return null;
  const nodes = POOL.okNodes().slice(0, 4);
  if (!nodes.length) return null;
  try {
    return await Promise.any(nodes.map(async (n) => {
      const r = await POOL.proxyFetch(n.px, url, {
        ms: timeoutMs,
        ua: headers['User-Agent'] || PAGE_UA,
        headers,
      });
      if (!r || r.status !== 200 || !r.body) throw new Error('px-status');
      const txt = Buffer.isBuffer(r.body) ? r.body.toString('utf8') : String(r.body);
      if (acceptFn && !acceptFn(txt)) throw new Error('px-invalid');
      return { text: txt, via: n.px };
    }));
  } catch (_) {
    return null;
  }
}

async function fetchJsonDirectOrPool(url, headers, timeoutMs) {
  const tmo = Math.max(1500, timeoutMs || 6000);
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(tmo) });
    if (r.ok) return await r.json();
  } catch (_) {}
  const pxRes = await poolRaceGet(url, headers, tmo, (txt) => txt.trim().startsWith('{'));
  if (pxRes) return JSON.parse(pxRes.text);
  throw new Error('manoda-fetch-failed');
}

async function fetchTextDirectOrPool(url, opts = {}) {
  const timeoutMs = Math.max(1200, opts.timeoutMs || 5000);
  const headers = opts.headers || { 'User-Agent': PAGE_UA, Accept: '*/*' };
  const method = opts.method || 'GET';
  try {
    const r = await fetch(url, {
      method,
      headers,
      body: opts.body,
      signal: AbortSignal.timeout(Math.min(timeoutMs, 3500)),
    });
    if (r.ok) {
      const txt = await r.text();
      if (txt && txt.length > 0 && !/^<!doctype html>\s*<html[^>]*>\s*<head>\s*<title>Just a moment/i.test(txt)) {
        return { text: txt, finalUrl: r.url || url, via: 'direct' };
      }
    }
  } catch (_) {}

  if (method === 'GET') {
    const pxRes = await poolRaceGet(
      url,
      headers,
      Math.min(timeoutMs, 4500),
      txt => txt && txt.length > 0 && !/Just a moment|Attention Required!/i.test(txt)
    );
    if (pxRes) return { text: pxRes.text, finalUrl: url, via: 'pool' };
  }
  return null;
}

async function ensureCatalog(deadlineMs) {
  if (CATALOG_CACHE.at && Date.now() - CATALOG_CACHE.at < CATALOG_TTL_MS && (CATALOG_CACHE.movies.length || CATALOG_CACHE.series.length)) {
    return CATALOG_CACHE;
  }
  if (CATALOG_CACHE.inflight) return CATALOG_CACHE.inflight;

  const left = deadlineMs ? Math.max(2500, deadlineMs - Date.now()) : 7000;
  CATALOG_CACHE.inflight = (async () => {
    const paths = [
      '/v1/api/videos?type=bollywood&channel=pikashow',
      '/v1/api/videos?type=hollywood&channel=pikashow',
      '/v1/api/videos?type=series&channel=pikashow',
    ];
    const results = await Promise.allSettled(
      paths.map(p => fetchJsonDirectOrPool(API_BASE + p, signHeaders('GET', p), Math.min(6500, left)))
    );

    const movies = [];
    const series = [];
    CATALOG_CACHE.byImdb.clear();
    CATALOG_CACHE.byTitle.clear();

    const addRecords = (arr, kind) => {
      for (const raw of arr) {
        if (!raw || !raw.t) continue;
        const servers = parseLayerAServers(raw);
        const imdb = extractImdb(raw.i) || extractImdb(servers.map(s => s.url).join(' '));
        const entry = {
          kind,
          title: String(raw.t).trim(),
          norm: normTitle(raw.t),
          year: parseYear(raw.y),
          imdb,
          genre: String(raw.g || '').trim(),
          quality: String(raw.q || 'HD').trim(),
          servers,
          detail: Array.isArray(raw.detail) ? raw.detail : null,
        };
        if (kind === 'series') indexEntry(series, entry);
        else indexEntry(movies, entry);
      }
    };

    if (results[0].status === 'fulfilled' && Array.isArray(results[0].value && results[0].value.records)) {
      addRecords(results[0].value.records, 'bollywood');
    }
    if (results[1].status === 'fulfilled' && Array.isArray(results[1].value && results[1].value.records)) {
      addRecords(results[1].value.records, 'hollywood');
    }
    if (results[2].status === 'fulfilled' && Array.isArray(results[2].value && results[2].value.series)) {
      addRecords(results[2].value.series, 'series');
    }

    if (movies.length || series.length) {
      CATALOG_CACHE.movies = movies;
      CATALOG_CACHE.series = series;
      CATALOG_CACHE.at = Date.now();
    }
    return CATALOG_CACHE;
  })().finally(() => {
    CATALOG_CACHE.inflight = null;
  });

  return CATALOG_CACHE.inflight;
}

function findBestEntry(cat, { imdb, title, year, type }) {
  const isTv = type === 'tv' || type === 'series';
  const wantImdb = extractImdb(imdb);
  const wantYear = parseYear(year);
  const wantNorm = normTitle(title);

  const scoreEntry = (e) => {
    const urls = (e.servers || []).map(s => s.url).join(' ');
    let sc = (wantYear && e.year && Math.abs(e.year - wantYear) <= 1) ? 10 : 0;
    if (/malenkihuj\.site/i.test(urls)) sc += 20;
    else if (/getm3u8|\.m3u8/i.test(urls)) sc += 8;
    if (/difox|hetka|quske/i.test(urls)) sc += 3;
    if (/streamtape|streamsb/i.test(urls) && !/getm3u8/i.test(urls)) sc -= 4;
    return sc;
  };
  if (wantImdb && cat.byImdb.has(wantImdb)) {
    const hits = cat.byImdb.get(wantImdb).filter(e => (isTv ? e.kind === 'series' : e.kind !== 'series'));
    const titleHits = wantNorm ? (cat.byTitle.get(wantNorm) || []).filter(e => (isTv ? e.kind === 'series' : e.kind !== 'series')) : [];
    const combined = [...new Set([...hits, ...titleHits])].sort((a, b) => scoreEntry(b) - scoreEntry(a));
    if (combined.length) {
      const mergedServers = [];
      const seenU = new Set();
      for (const h of combined.slice(0, 3)) {
        for (const s of (h.servers || [])) {
          if (!seenU.has(s.url)) { seenU.add(s.url); mergedServers.push(s); }
        }
      }
      return Object.assign({}, combined[0], { servers: mergedServers });
    }
  }

  const pool = isTv ? cat.series : cat.movies;
  if (!wantNorm) return null;

  const exact = cat.byTitle.get(wantNorm);
  if (exact && exact.length) {
    const scoped = exact.filter(e => (isTv ? e.kind === 'series' : e.kind !== 'series'));
    if (scoped.length) {
      const rankEntry = (e) => {
        const urls = (e.servers || []).map(s => s.url).join(' ');
        let sc = (wantYear && e.year && Math.abs(e.year - wantYear) <= 1) ? 10 : 0;
        if (/getm3u8|\.m3u8|malenkihuj/i.test(urls)) sc += 5;
        if (/\/play\/|pikachu\.app/i.test(urls)) sc += 3;
        if (/streamtape|streamsb/i.test(urls) && !/getm3u8/i.test(urls)) sc -= 4;
        return sc;
      };
      scoped.sort((a, b) => rankEntry(b) - rankEntry(a));
      return scoped[0];
    }
  }

  const wantTokens = wantNorm.split(' ').filter(Boolean);
  if (!wantTokens.length) return null;
  let best = null;
  let bestScore = 0;

  for (const e of pool) {
    if (!e.norm) continue;
    if (wantYear && e.year && Math.abs(e.year - wantYear) > 2) continue;
    let score = 0;
    if (e.norm === wantNorm) score = 1.0;
    else {
      const eTokens = new Set(e.norm.split(' ').filter(Boolean));
      let common = 0;
      for (const tk of wantTokens) if (eTokens.has(tk)) common++;
      const union = new Set([...wantTokens, ...eTokens]).size || 1;
      score = common / union;
      if (common === wantTokens.length && Math.abs(eTokens.size - wantTokens.length) <= 1) score += 0.25;
    }
    if (wantYear && e.year && e.year === wantYear) score += 0.15;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return bestScore >= 0.72 ? best : null;
}

function getSeriesEpisodeServers(entry, season, episode) {
  if (!entry || !Array.isArray(entry.detail)) return entry ? entry.servers : [];
  const sNum = Number(season || 1);
  const eNum = Number(episode || 1);
  const sRec = entry.detail.find(d => Number(String(d.season || '').replace(/[^\d]/g, '')) === sNum)
    || entry.detail[sNum - 1]
    || null;
  if (!sRec || !Array.isArray(sRec.episodes)) return [];
  const epRec = sRec.episodes.find(ep => Number(String(ep.e || ep.episode || '').replace(/[^\d]/g, '')) === eNum)
    || sRec.episodes[eNum - 1]
    || null;
  return epRec ? parseLayerAServers(epRec) : [];
}

function parsePlaylistMaster(txt, baseUrl) {
  const lines = String(txt || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l.startsWith('#EXT-X-STREAM-INF:')) continue;
    let url = '';
    for (let j = i + 1; j < lines.length; j++) {
      const nxt = lines[j].trim();
      if (nxt && !nxt.startsWith('#')) { url = nxt; break; }
    }
    if (!url) continue;
    let abs = url;
    try { abs = new URL(url, baseUrl).toString(); } catch (_) {}
    const resM = /RESOLUTION=\d+x(\d+)/i.exec(l);
    const bwM = /BANDWIDTH=(\d+)/i.exec(l);
    const q = resM ? resM[1] : (bwM ? (Number(bwM[1]) > 2500000 ? '1080' : Number(bwM[1]) > 1000000 ? '720' : '480') : '720');
    variants.push({ quality: q, url: abs });
  }
  return variants;
}

function detectLangFromTitle(title) {
  const s = String(title || '').toLowerCase();
  const found = [];
  if (/\bhindi\b/.test(s)) found.push('Hindi');
  if (/\benglish\b|\beng\b/.test(s)) found.push('English');
  if (/\bbengali\b|\bbangla\b/.test(s)) found.push('Bengali');
  if (/\btamil\b/.test(s)) found.push('Tamil');
  if (/\btelugu\b/.test(s)) found.push('Telugu');
  if (/\bmalayalam\b/.test(s)) found.push('Malayalam');
  if (/\bkannada\b/.test(s)) found.push('Kannada');
  if (/\bpunjabi\b/.test(s)) found.push('Punjabi');
  if (/\bmarathi\b/.test(s)) found.push('Marathi');
  if (/\burdu\b/.test(s)) found.push('Urdu');
  return found.length ? found : ['Original'];
}

function detectQualityFromText(txt, fallback = '720') {
  const s = String(txt || '');
  if (/\b(?:2160|4k|uhd)\b/i.test(s)) return '2160';
  if (/\b1080p?\b/i.test(s)) return '1080';
  if (/\b720p?\b/i.test(s)) return '720';
  if (/\b480p?\b/i.test(s)) return '480';
  return fallback;
}

function parsePlayerConfig(html) {
  const s = String(html || '');
  const m = /new\s+HDVBPlayer\s*\(\s*(\{[\s\S]*?\})\s*\)/i.exec(s)
    || /var\s+p3\s*=\s*(\{[\s\S]*?\})\s*;/i.exec(s);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch (_) {
    const fileM = /["']?file["']?\s*:\s*["']([^"']+)["']/i.exec(m[1]);
    const keyM = /["']?key["']?\s*:\s*["']([^"']+)["']/i.exec(m[1]);
    return fileM ? { file: fileM[1], key: keyM ? keyM[1] : '' } : null;
  }
}

async function postPlaylistJson(domain, fileOrPath, csrfKey, referer, deadlineMs) {
  const clean = String(fileOrPath || '');
  const pathUrl = clean.startsWith('http')
    ? clean
    : clean.startsWith('~')
      ? `https://${domain}/playlist/${clean.slice(1)}${clean.endsWith('.txt') ? '' : '.txt'}`
      : `https://${domain}${clean.startsWith('/') ? '' : '/'}${clean}`;
  const res = await fetchTextDirectOrPool(pathUrl, {
    method: 'POST',
    timeoutMs: Math.min(4000, Math.max(1200, deadlineMs - Date.now())),
    headers: {
      'User-Agent': PAGE_UA,
      Accept: '*/*',
      Origin: `https://${domain}`,
      Referer: referer,
      'X-CSRF-TOKEN': csrfKey || '',
      'X-Requested-With': REQ_WITH,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: '',
  });
  if (!res || !res.text) return null;
  const t = res.text.trim();
  if (/\.m3u8/i.test(t) && /^https?:\/\//i.test(t)) return { m3u8: t };
  try {
    return JSON.parse(t);
  } catch (_) {
    return /https?:\/\/[^\s"']+\.m3u8[^\s"']*/i.test(t) ? { m3u8: t.match(/https?:\/\/[^\s"']+\.m3u8[^\s"']*/i)[0] } : null;
  }
}

async function resolveOneServer(srv, entry, arg, deadlineMs) {
  const url = String(srv && srv.url || '').trim();
  if (!url) return [];
  const left = () => Math.max(800, deadlineMs - Date.now());
  const defaultAudio = entry.kind === 'bollywood' ? 'Hindi' : detectLangFromTitle(entry.title)[0];
  const defaultQual = detectQualityFromText(entry.quality, '720');

  // Case A: Direct getm3u8 / .m3u8 playlist (malenkihuj.site etc.)
  if (/getm3u8|\.m3u8(?:$|\?)/i.test(url)) {
    const origin = (() => { try { return new URL(url).origin + '/'; } catch { return REF; } })();
    const hdrs = { 'User-Agent': PAGE_UA, Referer: origin, Origin: origin.replace(/\/$/, '') };
    const r = await fetchTextDirectOrPool(url, { timeoutMs: Math.min(4500, left()), headers: hdrs });
    if ((!r || !/#EXTM3U/i.test(r.text)) && /\/getm3u8\//i.test(url) && !/malenkihuj\.site/i.test(url)) {
      const mUrl = url.replace(/^https?:\/\/[^/]+/i, 'https://malenkihuj.site');
      const mHdrs = { 'User-Agent': PAGE_UA, Referer: 'https://malenkihuj.site/', Origin: 'https://malenkihuj.site' };
      const mr = await fetchTextDirectOrPool(mUrl, { timeoutMs: Math.min(3500, left()), headers: mHdrs });
      if (mr && /#EXTM3U/i.test(mr.text)) {
        const variants = parsePlaylistMaster(mr.text, mUrl);
        variants.sort((a, b) => Number(b.quality) - Number(a.quality));
        return [{
          url: mUrl,
          type: 'hls',
          quality: (variants[0] && variants[0].quality) || defaultQual,
          audio: defaultAudio,
          audioList: [defaultAudio],
          server: srv.label || 'PikaShow',
          headers: mHdrs,
          needsProxy: true,
        }];
      }
    }
    if (!r || !/#EXTM3U/i.test(r.text)) return [];
    const variants = parsePlaylistMaster(r.text, url);
    if (!variants.length) {
      return [{
        url,
        type: 'hls',
        quality: defaultQual,
        audio: defaultAudio,
        audioList: [defaultAudio],
        server: srv.label || 'PikaShow',
        headers: hdrs,
        needsProxy: true,
      }];
    }
    // Emit top quality + 720p (deduped) + full master card
    variants.sort((a, b) => Number(b.quality) - Number(a.quality));
    const top = variants[0];
    return [{
      url,
      type: 'hls',
      quality: top.quality || defaultQual,
      audio: defaultAudio,
      audioList: [defaultAudio],
      server: srv.label || 'PikaShow',
      headers: hdrs,
      needsProxy: true,
    }];
  }

  // Case B: Direct MP4 / MKV (exclude HTML embed wrappers like streamtape/streamsb)
  if (/\.(?:mp4|mkv)(?:$|\?)/i.test(url) && !/\/(?:e|v)\/|streamtape|streamsb|dood|mixdrop/i.test(url)) {
    return [{
      url,
      type: /\.mkv/i.test(url) ? 'mkv' : 'mp4',
      quality: detectQualityFromText(url, defaultQual),
      audio: defaultAudio,
      audioList: [defaultAudio],
      server: srv.label || 'PikaShow',
      headers: { 'User-Agent': PAGE_UA, Referer: REF },
    }];
  }

  // Case C: Server1 HDVBPlayer / p3 embed (/play/ or pikachu.app&?sinku)
  if (/\/play\/|pikachu\.app/i.test(url)) {
    let domain = '';
    try { domain = new URL(url).hostname; } catch { return []; }
    let page = await fetchTextDirectOrPool(url, {
      timeoutMs: Math.min(3800, left()),
      headers: {
        'User-Agent': PAGE_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'X-Requested-With': REQ_WITH,
        Referer: REF,
      },
    });
    if ((!page || !page.text) && /difox453rub\.com|hetka452fer\.com/i.test(domain)) {
      const altDom = 'quske451vub.com';
      const altUrl = url.replace(domain, altDom);
      page = await fetchTextDirectOrPool(altUrl, {
        timeoutMs: Math.min(3500, left()),
        headers: {
          'User-Agent': PAGE_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'X-Requested-With': REQ_WITH,
          Referer: REF,
        },
      });
      if (page && page.text) domain = altDom;
    }
    if (!page || !page.text) return [];
    const pc = parsePlayerConfig(page.text);
    if (!pc || !pc.file) return [];
    const data = await postPlaylistJson(domain, pc.file, pc.key, url, deadlineMs);
    if (!data) return [];

    const out = [];
    const pushM3u8 = (m3u8Url, audioLabel) => {
      if (!m3u8Url || !/^https?:\/\//i.test(m3u8Url)) return;
      const al = detectLangFromTitle(audioLabel || entry.title);
      out.push({
        url: m3u8Url,
        type: 'hls',
        quality: detectQualityFromText(m3u8Url + ' ' + audioLabel, defaultQual),
        audio: al[0],
        audioList: al,
        server: srv.label || 'Server1',
        headers: { 'User-Agent': PAGE_UA, Referer: `https://${domain}/`, Origin: `https://${domain}` },
        needsProxy: true,
      });
    };

    if (typeof data === 'string') {
      pushM3u8(data, defaultAudio);
    } else if (data.m3u8) {
      pushM3u8(data.m3u8, defaultAudio);
    } else if (Array.isArray(data)) {
      // Multi-language [{title, file}] or series [{title, folder}]
      let items = data;
      if (data[0] && Array.isArray(data[0].folder)) {
        const sWant = Number(arg.season || 1);
        const eWant = Number(arg.episode || 1);
        const sNode = data.find(x => Number(String(x.title || '').replace(/[^\d]/g, '')) === sWant) || data[0];
        const eps = Array.isArray(sNode && sNode.folder) ? sNode.folder : [];
        const eNode = eps.find(x => Number(String(x.title || '').replace(/[^\d]/g, '')) === eWant) || eps[0];
        items = Array.isArray(eNode && eNode.folder) ? eNode.folder : (eNode && eNode.file ? [eNode] : []);
      }
      const jobs = items.slice(0, 4).map(async (it) => {
        if (!it || !it.file || Date.now() > deadlineMs - 250) return;
        if (/^https?:\/\//i.test(it.file)) { pushM3u8(it.file, it.title); return; }
        const sub = await postPlaylistJson(domain, it.file, pc.key, url, deadlineMs);
        if (typeof sub === 'string') pushM3u8(sub, it.title);
        else if (sub && sub.m3u8) pushM3u8(sub.m3u8, it.title);
      });
      await Promise.allSettled(jobs);
    }
    return out;
  }

  return [];
}

async function resolve(arg) {
  const t0 = Date.now();
  const deadlineMs = Number(arg && arg.deadlineMs) || (t0 + 9500);
  const meta = (arg && arg.meta) || {};
  const title = cleanDisplayTitle(meta.title || arg.title || '');
  const year = meta.year || arg.year || '';
  const imdb = extractImdb(arg && arg.id) || extractImdb(meta.imdbId);
  const type = (arg && arg.type) || 'movie';

  if (!title && !imdb) return { streams: [], note: 'no-meta', ms: Date.now() - t0 };

  const ck = `${type}:${imdb || normTitle(title)}:${year}:${arg.season || ''}:${arg.episode || ''}`;
  const hit = RC.get(ck);
  if (hit && Date.now() - hit.at < RESULT_TTL_MS) return hit.res;

  const cat = await ensureCatalog(deadlineMs);
  const entry = findBestEntry(cat, { imdb, title, year, type });
  if (!entry) {
    return { streams: [], title, year: String(year || ''), note: 'not-in-catalog', ms: Date.now() - t0 };
  }

  const servers = (type === 'tv' || type === 'series')
    ? getSeriesEpisodeServers(entry, arg.season, arg.episode)
    : entry.servers;

  if (!servers.length) {
    return { streams: [], title: entry.title, year: String(entry.year || year || ''), note: 'no-servers', ms: Date.now() - t0 };
  }

  // Probe all playable servers in parallel (bounded by deadlineMs)
  const capServers = servers
    .filter(s => /getm3u8|\.m3u8|\/play\/|pikachu\.app|\.(?:mp4|mkv)/i.test(s.url) && !/\/(?:e|v)\/|streamtape|streamsb|dood|mixdrop/i.test(s.url))
    .sort((a, b) => (/malenkihuj\.site|getm3u8/i.test(b.url) ? 1 : 0) - (/malenkihuj\.site|getm3u8/i.test(a.url) ? 1 : 0))
    .slice(0, 6);
  const seenUrl = new Set();
  const streams = [];
  const tasks = capServers.map(s =>
    resolveOneServer(s, entry, arg, deadlineMs - 150)
      .then(list => {
        if (!Array.isArray(list)) return;
        for (const st of list) {
          if (!st || !st.url || seenUrl.has(st.url)) continue;
          seenUrl.add(st.url);
          streams.push(st);
        }
      })
      .catch(() => {})
  );
  await new Promise((done) => {
    let settled = 0;
    let grace = null;
    const hard = setTimeout(done, Math.max(800, deadlineMs - Date.now() - 100));
    if (hard.unref) hard.unref();
    const checkDone = () => {
      if (settled >= tasks.length) {
        clearTimeout(hard);
        if (grace) clearTimeout(grace);
        done();
      } else if (streams.length && !grace) {
        grace = setTimeout(() => { clearTimeout(hard); done(); }, 650);
        if (grace.unref) grace.unref();
      }
    };
    if (!tasks.length) { clearTimeout(hard); done(); return; }
    for (const p of tasks) p.finally(() => { settled++; checkDone(); });
  });

  streams.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));

  const res = {
    streams,
    title: entry.title,
    year: String(entry.year || year || ''),
    ms: Date.now() - t0,
    note: streams.length ? '' : 'empty',
  };
  if (streams.length) {
    if (RC.size >= 250 && !RC.has(ck)) RC.delete(RC.keys().next().value);
    RC.set(ck, { at: Date.now(), res });
  }
  return res;
}

function warmCatalog() { return ensureCatalog(Date.now() + 9000).catch(() => null); }

module.exports = {
  warmCatalog,
  resolve,
  signHeaders,
  xorDecode,
  parseLayerAServers,
  findBestEntry,
  ensureCatalog,
  parsePlayerConfig,
  parsePlaylistMaster,
  UA: PAGE_UA,
  REF,
  API_BASE,
};
