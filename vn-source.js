'use strict';

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const POOL = (() => { try { return require('./p4u-pool'); } catch (_) { return null; } })();

const BASE_URL = 'https://vidnest.fun';
const API_BASE = 'https://promox.vidnest.fun';
const REFERER = `${BASE_URL}/`;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TMDB_KEY = process.env.TMDB_KEY || process.env.TMDB_API_KEY || '439c478a771f35c05022f9feabcca01c';
const KEY_SALT = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
const B64_ALT = 'RB0fpH8ZEyVLkv7c2i6MAJ5u3IKFDxlS1NTsnGaqmXYdUrtzjwObCgQP94hoeW+/';

const VIDRIFT_WORKERS = [
  'https://vidrift-cf.money-2.workers.dev',
  'https://vidrift-cf.money-3.workers.dev',
  'https://vidrift-cf.money-4.workers.dev',
  'https://vidrift-cf.money-6.workers.dev',
  'https://vidrift-cf.money-10.workers.dev',
  'https://vidrift-cf.money-11.workers.dev',
  'https://vidrift-cf.money-12.workers.dev',
  'https://vidrift-cf.money-13.workers.dev',
];

const HLS_PROXIES = [
  'https://megacloud.animanga.fun',
  'https://upcloud.animanga.fun',
];

const SERVERS = [
  { path: 'onehd', displayName: 'Alfa', type: 'alfa' },
  { path: 'flixhq', displayName: 'Beta', type: 'beta' },
  { path: 'yflix', displayName: 'Catflix', type: 'catflix' },
  { path: 'allmovies', displayName: 'Delta', type: 'delta' },
  { path: 'rogflix', displayName: 'Filxer', type: 'filxer' },
  { path: 'vidzee', displayName: 'Gama', type: 'gama' },
  { path: 'vidlink', displayName: 'Hexa', type: 'hexa' },
  { path: 'ophim', displayName: 'Lamda', type: 'lamda' },
  { path: 'klikxxi', displayName: 'Ophim', type: 'ophim' },
  { path: 'rpmvid', displayName: 'Prime', type: 'prime' },
  { path: 'hollymoviehd', displayName: 'Sigma', type: 'sigma' },
  { path: 'nextgencloudfabric', displayName: 'Zeta', type: 'zeta' },
];

const ANIME_SERVERS = [
  { path: 'animehub', displayName: 'AnimeHub', defaultReferer: 'https://play2.echovideo.ru/' },
  { path: 'aniwave_hls', displayName: 'AniWave', defaultReferer: 'https://play.vhscdn.to/' },
];

const ARM_CACHE = new Map();
const AL_EP_CACHE = new Map();

const LANG_FIX = {
  'original': 'Original',
  'original audio': 'Original',
  'multi': 'Multi',
  'latin american spanish': 'Spanish (Latino)',
  'brazilian portuguese': 'Portuguese (BR)',
  'esla': 'Spanish (Latino)',
  'ptbr': 'Portuguese (BR)',
  'eng': 'English',
  'hin': 'Hindi',
};

const TMDB_CACHE = new Map();
const RC = new Map();

function cleanTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function normLang(raw, origLang = '') {
  const s = cleanTitle(raw);
  if (!s) return origLang || 'Original';
  const k = s.toLowerCase();
  if (LANG_FIX[k]) {
    if (LANG_FIX[k] === 'Original') return origLang || 'Original';
    return LANG_FIX[k];
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function sanitizeHeaders(raw) {
  const out = {};
  const canon = { referer: 'Referer', origin: 'Origin', 'user-agent': 'User-Agent', cookie: 'Cookie', authorization: 'Authorization' };
  for (const [rk, rv] of Object.entries(raw || {})) {
    const k0 = String(rk || '').trim();
    if (!k0 || rv == null || typeof rv === 'object') continue;
    if (/^(connection|accept|accept-encoding|host|content-length|range)$/i.test(k0)) continue;
    const k = canon[k0.toLowerCase()] || k0;
    const v = String(rv).trim();
    if (v) out[k] = v;
  }
  if (out.Origin) out.Origin = out.Origin.replace(/\/+$/, '');
  if (!out['User-Agent']) out['User-Agent'] = USER_AGENT;
  return out;
}

function request(url, { headers = {}, timeout = 2600, maxBytes = 65536, redirects = 2 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { return reject(e); }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(url, {
      family: 4,
      timeout,
      headers: Object.assign({ 'User-Agent': USER_AGENT }, headers),
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, url).href; } catch (e) { return reject(e); }
        return request(nextUrl, { headers, timeout, maxBytes, redirects: redirects - 1 }).then(resolve, reject);
      }
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
      };
      res.on('data', (c) => {
        chunks.push(c);
        total += c.length;
        if (maxBytes && total >= maxBytes) {
          res.destroy();
          finish();
        }
      });
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', (e) => { if (!done) { done = true; reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function fetchJson(url, timeout = 3200, headers = {}) {
  try {
    const r = await request(url, { timeout, headers, maxBytes: 1048576 });
    if (r.status >= 200 && r.status < 300) return JSON.parse(r.body);
    if (POOL && (r.status === 403 || r.status === 429 || r.status >= 500) && POOL.okNodes().length) {
      const pr = await POOL.pfetch(url, { ms: timeout, ua: USER_AGENT, headers, noDirect: true }).catch(() => null);
      if (pr && pr.status >= 200 && pr.status < 300 && pr.body) return JSON.parse(pr.body.toString('utf8'));
    }
    return { _status: r.status };
  } catch {
    if (POOL && POOL.okNodes().length) {
      try {
        const pr = await POOL.pfetch(url, { ms: timeout, ua: USER_AGENT, headers, noDirect: true });
        if (pr && pr.status >= 200 && pr.status < 300 && pr.body) return JSON.parse(pr.body.toString('utf8'));
      } catch {}
    }
    return null;
  }
}

function decryptV2(d, n) {
  const b = Buffer.from(String(d).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (b.length < 28) throw new Error('short-v2');
  const iv = b.subarray(0, 12);
  const tag = b.subarray(b.length - 16);
  const ct = b.subarray(12, b.length - 16);
  const key = crypto.createHash('sha256').update(`${n}|${KEY_SALT}`).digest();
  const dc = crypto.createDecipheriv('aes-256-gcm', key, iv);
  dc.setAuthTag(tag);
  return JSON.parse(Buffer.concat([dc.update(ct), dc.final()]).toString('utf8'));
}

function decryptAlt(data) {
  const bytes = [];
  let buf = 0;
  let cnt = 0;
  for (let i = 0; i < data.length; i++) {
    const v = B64_ALT.indexOf(data[i]);
    if (v < 0) continue;
    buf = ((buf << 6) | v) & 0xffffff;
    cnt += 6;
    if (cnt >= 8) {
      cnt -= 8;
      bytes.push((buf >> cnt) & 255);
    }
  }
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

async function toTmdb(id, type) {
  const raw = String(id || '').trim();
  const ck = type + ':' + raw;
  if (TMDB_CACHE.has(ck)) return TMDB_CACHE.get(ck);

  let out = { tmdbId: 0, title: '', year: '' };
  const tmdbM = raw.match(/^(?:tmdb:?)?(\d+)$/i);
  if (tmdbM) {
    out.tmdbId = Number(tmdbM[1]);
  } else {
    const imdbM = raw.match(/^(tt\d+)/i);
    if (imdbM) {
      const findUrl = `https://api.themoviedb.org/3/find/${imdbM[1]}?api_key=${TMDB_KEY}&external_source=imdb_id`;
      const data = await fetchJson(findUrl, 2200);
      if (data) {
        const isTv = type === 'tv' || type === 'series';
        const list = isTv
          ? (data.tv_results && data.tv_results.length ? data.tv_results : data.movie_results)
          : (data.movie_results && data.movie_results.length ? data.movie_results : data.tv_results);
        const item = Array.isArray(list) ? list[0] : null;
        if (item && item.id) {
          out.tmdbId = Number(item.id);
          out.title = cleanTitle(item.title || item.name || '');
          out.year = String(item.release_date || item.first_air_date || '').slice(0, 4);
          const origIso = String(item.original_language || '').trim().toLowerCase();
          out.originalLanguage = LANG_FIX[origIso] || ({
            en: 'English', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', hi: 'Hindi',
            bn: 'Bengali', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada',
            es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
            ru: 'Russian', ar: 'Arabic', tr: 'Turkish', th: 'Thai', id: 'Indonesian',
          }[origIso] || '');
        }
      }
    }
  }

  if (TMDB_CACHE.size >= 500 && !TMDB_CACHE.has(ck)) TMDB_CACHE.delete(TMDB_CACHE.keys().next().value);
  if (out.tmdbId) TMDB_CACHE.set(ck, out);
  return out;
}

async function fetchRuntime(tmdbId, mt, se, ep) {
  if (!tmdbId) return 0;
  try {
    if (mt === 'movie') {
      const m = await fetchJson(`https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${TMDB_KEY}&language=en-US`, 2000);
      return (m && Number(m.runtime)) || 0;
    }
    const [eData, sData] = await Promise.all([
      fetchJson(`https://api.themoviedb.org/3/tv/${tmdbId}/season/${se}/episode/${ep}?api_key=${TMDB_KEY}&language=en-US`, 2000),
      fetchJson(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${TMDB_KEY}&language=en-US`, 2000),
    ]);
    return (eData && Number(eData.runtime)) || (sData && Array.isArray(sData.episode_run_time) && Number(sData.episode_run_time[0])) || 0;
  } catch {
    return 0;
  }
}

async function fetchServerPayload(server, tmdbId, mt, se, ep) {
  const path = mt === 'movie'
    ? `/${server.path}/movie/${tmdbId}`
    : `/${server.path}/tv/${tmdbId}/${se}/${ep}`;
  const reqHeaders = {
    'User-Agent': USER_AGENT,
    'Referer': REFERER,
    'Origin': BASE_URL,
  };
  let raw = null;
  const tStart = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const url = `${API_BASE}${path}?_n=${encodeURIComponent(nonce)}`;
    const res = await fetchJson(url, attempt === 0 ? 2400 : 1500, reqHeaders);
    if (res && !res._status) {
      raw = res;
      break;
    }
    if (attempt === 0 && (Date.now() - tStart) < 1800 && (!res || res._status === 502 || res._status === 503 || res._status === 429)) {
      continue;
    }
    break;
  }
  if (!raw || typeof raw !== 'object') return null;
  try {
    if (Number(raw.v) === 2 && typeof raw.d === 'string') return decryptV2(raw.d, raw.n);
    if (raw.encrypted && typeof raw.data === 'string') return decryptAlt(raw.data);
  } catch {
    return null;
  }
  return raw;
}

function extractEntries(payload) {
  const sharedHeaders = payload.headers && typeof payload.headers === 'object' ? payload.headers : {};
  const arr = x => (Array.isArray(x) ? x : []);
  const streamObj = payload.data && payload.data.stream && typeof payload.data.stream === 'object'
    ? payload.data.stream
    : null;
  const qualityEntries = [];
  if (streamObj && streamObj.qualities) {
    if (Array.isArray(streamObj.qualities)) {
      for (const qItem of streamObj.qualities) {
        if (qItem && qItem.url) {
          qualityEntries.push({
            url: qItem.url,
            quality: qItem.quality || qItem.label || '',
            type: qItem.type || 'mp4',
          });
        }
      }
    } else if (typeof streamObj.qualities === 'object') {
      for (const [qKey, qVal] of Object.entries(streamObj.qualities)) {
        if (qVal && qVal.url) {
          qualityEntries.push({
            url: qVal.url,
            quality: qVal.quality || qKey,
            type: qVal.type || 'mp4',
          });
        }
      }
    }
  }
  const raw = [
    payload.url ? { url: payload.url, quality: payload.quality, type: payload.type, language: payload.language } : null,
    ...arr(payload.streams),
    ...arr(payload.sources),
    (streamObj && streamObj.playlist)
      ? { url: streamObj.playlist, quality: 'auto', type: 'hls' }
      : null,
    ...qualityEntries,
  ];
  return raw
    .filter(x => x && x.url)
    .map(x => ({
      url: String(x.url).trim().replace(/\s+/g, ''),
      language: String(x.language || '').trim(),
      qualityHint: String(x.quality || '').trim(),
      type: String(x.type || '').trim().toLowerCase(),
      headers: (x.headers && typeof x.headers === 'object') ? x.headers : sharedHeaders,
    }));
}

function detectQuality(text) {
  const v = String(text || '');
  if (/\b(4k|2160p?)\b/i.test(v)) return '2160';
  const m = v.match(/\b(1440|1080|720|480|360)p?\b/i);
  return m ? m[1] : 'Auto';
}

function parseMasterInfo(txt) {
  let maxBw = 0;
  let maxH = 0;
  const rx = /#EXT-X-STREAM-INF:([^\r\n]*)/g;
  let m;
  while ((m = rx.exec(txt || '')) !== null) {
    const bwM = m[1].match(/BANDWIDTH=(\d+)/);
    if (bwM) maxBw = Math.max(maxBw, Number(bwM[1]) || 0);
    const resM = m[1].match(/RESOLUTION=\d+x(\d+)/i);
    if (resM) maxH = Math.max(maxH, Number(resM[1]) || 0);
  }
  let tier = '';
  if (maxH >= 2000) tier = '2160';
  else if (maxH >= 1300) tier = '1440';
  else if (maxH >= 1000) tier = '1080';
  else if (maxH >= 700) tier = '720';
  else if (maxH >= 450) tier = '480';
  return { bandwidth: maxBw, tier };
}

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  return Math.max(1, Math.round(n / 1048576)) + ' MB';
}

function proxyWrapUrl(targetUrl, hdrs, proxyIdx = 0) {
  const px = HLS_PROXIES[proxyIdx % HLS_PROXIES.length];
  return `${px}/proxy?url=${encodeURIComponent(targetUrl)}&headers=${encodeURIComponent(JSON.stringify(hdrs || {}))}`;
}

async function resolveRelayedUrl(relPath, startIdx) {
  const path = relPath.startsWith('/') ? relPath : '/' + relPath;
  for (let i = 0; i < 2; i++) {
    const u = `${VIDRIFT_WORKERS[(startIdx + i) % VIDRIFT_WORKERS.length]}${path}`;
    try {
      const r = await request(u, { timeout: 1900, maxBytes: 32768 });
      if ((r.status === 200 || r.status === 206) && /^\s*#EXTM3U/i.test(r.body)) {
        return { url: u, playlistText: r.body, headers: { 'User-Agent': USER_AGENT } };
      }
    } catch {}
  }
  return null;
}

async function probeCandidate(cand, budgetMs = 2000) {
  if (cand.isRel) {
    const r = await resolveRelayedUrl(cand.relPath, cand.rrIdx);
    if (!r) return null;
    cand.url = r.url;
    cand.headers = r.headers;
    return { ok: true, playlistText: r.playlistText, totalBytes: 0 };
  }

  const hdrs = Object.assign({}, cand.headers);
  const targetForExt = cand.rawUrl || cand.url;
  const isM3u8 = cand.type === 'hls' || (cand.type !== 'mp4' && /\.m3u8(\?|$)|\/hls\/|master\.txt/i.test(targetForExt));
  if (!isM3u8) hdrs.Range = 'bytes=0-2047';

  let r = null;
  try {
    r = await request(cand.url, { headers: hdrs, timeout: budgetMs, maxBytes: 32768 });
  } catch {
    r = null;
  }

  const okResp = (resp) => {
    if (!resp || (resp.status !== 200 && resp.status !== 206)) return null;
    const head = resp.body.replace(/^\uFEFF/, '').trimStart().slice(0, 600);
    if (/^<(!doctype|html|head|body)/i.test(head)) return null;
    if (/error code:\s*\d+/i.test(head)) return null;
    if (/^#EXTM3U/i.test(head)) {
      if (/%3C(?:!doctype|html|head|body)|<(?:!doctype|html)\b/i.test(resp.body)) return null;
      return { ok: true, playlistText: resp.body, totalBytes: 0 };
    }
    if (/<MPD[\s>]/i.test(head)) return { ok: true, playlistText: '', totalBytes: 0 };
    if (isM3u8) return null;
    const cr = String(resp.headers['content-range'] || '').match(/\/(\d+)\s*$/);
    const cl = String(resp.headers['content-length'] || '');
    const totalBytes = cr ? Number(cr[1]) : (resp.status === 200 && /^\d+$/.test(cl) ? Number(cl) : 0);
    return { ok: true, playlistText: '', totalBytes };
  };

  let hit = okResp(r);
  if (hit) return hit;

  if (cand.url.includes('/proxy?url=')) {
    const pxHdrs = sanitizeHeaders(cand.rawHeaders || {});
    for (let altIdx = 0; altIdx < HLS_PROXIES.length; altIdx++) {
      const wrappedAlt = proxyWrapUrl(cand.rawUrl || cand.url, pxHdrs, altIdx);
      if (wrappedAlt === cand.url) continue;
      try {
        const retryHdrs = isM3u8 ? { Referer: REFERER } : { Referer: REFERER, Range: 'bytes=0-2047' };
        const pr2 = await request(wrappedAlt, { headers: retryHdrs, timeout: 1800, maxBytes: 32768 });
        hit = okResp(pr2);
        if (hit) {
          cand.url = wrappedAlt;
          cand.headers = { 'User-Agent': USER_AGENT, Referer: REFERER };
          return hit;
        }
      } catch {}
    }
  }

  if (isM3u8 && !cand.url.includes('/proxy?url=') && !cand.url.includes('workers.dev/hls/')) {
    const pxHdrs = sanitizeHeaders(cand.rawHeaders || {});
    if (cand.server === 'Prime' && !pxHdrs.Referer) {
      pxHdrs.Referer = 'https://vidora.stream/';
      pxHdrs.Origin = 'https://vidora.stream';
    }
    const startIdx = cand.server === 'Prime' ? 1 : 0;
    for (let i = 0; i < HLS_PROXIES.length; i++) {
      const pxIdx = (startIdx + i) % HLS_PROXIES.length;
      const wrapped = proxyWrapUrl(cand.url, pxHdrs, pxIdx);
      try {
        const pr = await request(wrapped, { headers: { Referer: REFERER }, timeout: 2000, maxBytes: 32768 });
        hit = okResp(pr);
        if (hit) {
          cand.url = wrapped;
          cand.headers = { 'User-Agent': USER_AGENT, Referer: REFERER };
          return hit;
        }
      } catch {}
    }
  }

  return null;
}

async function fetchArmEntries(imdbId, tmdbId) {
  const key = imdbId ? `imdb:${imdbId}` : `tmdb:${tmdbId}`;
  const hit = ARM_CACHE.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.val;

  let data = null;
  if (imdbId) {
    data = await fetchJson(`https://arm.haglund.dev/api/v2/imdb?id=${encodeURIComponent(imdbId)}`, 1800);
  }
  if ((!Array.isArray(data) || !data.length) && tmdbId) {
    data = await fetchJson(`https://arm.haglund.dev/api/v2/themoviedb?id=${encodeURIComponent(tmdbId)}`, 1800);
  }
  const val = Array.isArray(data) ? data.filter((x) => x && Number(x.anilist) > 0) : [];
  if (ARM_CACHE.size >= 400) ARM_CACHE.delete(ARM_CACHE.keys().next().value);
  ARM_CACHE.set(key, { at: Date.now(), val });
  return val;
}

async function fetchAniListEpisodeCounts(ids) {
  const missing = ids.filter((id) => !AL_EP_CACHE.has(id));
  if (missing.length) {
    try {
      const r = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          query: 'query($ids:[Int]){Page(perPage:20){media(id_in:$ids,type:ANIME){id episodes}}}',
          variables: { ids: missing },
        }),
        signal: AbortSignal.timeout(1600),
      });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        const list = (j && j.data && j.data.Page && j.data.Page.media) || [];
        for (const m of list) {
          if (m && m.id) {
            if (AL_EP_CACHE.size >= 500) AL_EP_CACHE.delete(AL_EP_CACHE.keys().next().value);
            AL_EP_CACHE.set(Number(m.id), Number(m.episodes) || 0);
          }
        }
      }
    } catch {}
  }
  return ids.map((id) => AL_EP_CACHE.get(id) || 0);
}

async function resolveAnimeTarget(imdbId, tmdbId, mt, se, ep, meta) {
  const entries = await fetchArmEntries(imdbId, tmdbId);
  if (!entries.length) return null;

  if (mt === 'movie') {
    const mov = entries.find((x) => String(x.media || '').toUpperCase() === 'MOVIE') || entries[0];
    return mov ? { anilistId: Number(mov.anilist), targetEp: 1 } : null;
  }

  const tvEntries = entries.filter((x) => /^(?:TV|TV_SHORT|ONA)$/i.test(String(x.media || '')));
  if (!tvEntries.length) return null;

  const continuousOnly = tvEntries.filter((x) => x['themoviedb-season'] == null);
  if (continuousOnly.length === 1 && tvEntries.length === 1) {
    let absEp = ep;
    if (se > 1 && meta && Array.isArray(meta.seasons) && meta.seasons.length) {
      let sum = 0;
      for (const s of meta.seasons) {
        if (s && s.season_number > 0 && s.season_number < se) sum += Number(s.episode_count) || 0;
      }
      if (sum > 0) absEp = sum + ep;
    }
    return { anilistId: Number(continuousOnly[0].anilist), targetEp: absEp };
  }

  let seasonMatches = tvEntries.filter((x) => Number(x['themoviedb-season']) === se);
  if (se === 1 && seasonMatches.length > 1) {
    const nonSequel = seasonMatches.filter((x) => {
      const slug = String(x['anime-planet'] || '');
      return !/(?:season-\d+|2nd-season|3rd-season|culling-game|final-season|part-ii|part-2|part-3)/i.test(slug);
    });
    if (nonSequel.length) seasonMatches = nonSequel;
  }
  if (!seasonMatches.length) {
    seasonMatches = se === 1 ? tvEntries : [];
  }
  if (!seasonMatches.length) return null;

  seasonMatches.sort((a, b) => Number(a.anilist) - Number(b.anilist));
  if (seasonMatches.length === 1 || ep <= 12) {
    return { anilistId: Number(seasonMatches[0].anilist), targetEp: ep };
  }

  const ids = seasonMatches.slice(0, 4).map((x) => Number(x.anilist));
  const counts = await fetchAniListEpisodeCounts(ids);
  let offset = 0;
  for (let i = 0; i < ids.length; i++) {
    const cnt = counts[i] || 0;
    if (!cnt || ep <= offset + cnt) {
      return { anilistId: ids[i], targetEp: Math.max(1, ep - offset) };
    }
    offset += cnt;
  }
  return { anilistId: ids[0], targetEp: ep };
}

async function fetchAnimePayload(server, anilistId, ep, lang) {
  const path = `/${server.path}/${anilistId}/${ep}/${lang}`;
  const reqHeaders = {
    'User-Agent': USER_AGENT,
    'Referer': REFERER,
    'Origin': BASE_URL,
  };
  const nonce = crypto.randomBytes(16).toString('base64url');
  const raw = await fetchJson(`${API_BASE}${path}?_n=${encodeURIComponent(nonce)}`, 2300, reqHeaders);
  if (!raw || raw._status || typeof raw !== 'object') return null;
  try {
    if (Number(raw.v) === 2 && typeof raw.d === 'string') return decryptV2(raw.d, raw.n);
    if (raw.encrypted && typeof raw.data === 'string') return decryptAlt(raw.data);
  } catch {
    return null;
  }
  return raw;
}

async function resolve({ id, type, season, episode, meta, deadlineMs } = {}) {
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 0;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 0;

  const ck = `${mt}:${id}:${se}:${ep}`;
  const cached = RC.get(ck);
  const cachedTtl = cached && cached.res && cached.res.streams && cached.res.streams.length
    ? (cached.res._partial ? 10000 : 180000)
    : 15000;
  if (cached && Date.now() - cached.at < cachedTtl) return cached.res;

  const t0 = Date.now();
  const info = (meta && meta.tmdbId)
    ? { tmdbId: Number(meta.tmdbId), title: cleanTitle(meta.title || ''), year: String(meta.year || '') }
    : await toTmdb(id, mt);
  if (!info.tmdbId) {
    return { streams: [], title: info.title, year: info.year, ms: Date.now() - t0, note: 'no-tmdb' };
  }

  const knownRuntime = (meta && (Number(meta.epRuntime) || Number(meta.runtime))) || 0;
  const runtimePromise = knownRuntime
    ? Promise.resolve(knownRuntime)
    : fetchRuntime(info.tmdbId, mt, se, ep);

  const subtitles = [];
  const seenSubs = new Set();
  const verified = [];
  let rrIdx = Math.floor(Math.random() * VIDRIFT_WORKERS.length);
  let totalCandidates = 0;
  let finishedProbes = 0;
  const totalBudget = deadlineMs ? Math.max(4000, Math.min(9600, deadlineMs - Date.now() - 120)) : 9200;

  const imdbId = (meta && meta.imdbId) || (/^tt\d+/i.test(String(id || '')) ? String(id).toLowerCase() : '');
  const shouldProbeAnime = meta ? (meta.isAnimation === true) : Boolean(imdbId);

  const animeAndProbeJob = shouldProbeAnime
    ? (async () => {
        const target = await resolveAnimeTarget(imdbId, info.tmdbId, mt, se, ep, meta);
        if (!target || !target.anilistId) return;
        const combos = [];
        for (const srv of ANIME_SERVERS) {
          for (const lang of ['sub', 'dub']) combos.push({ srv, lang });
        }
        await Promise.allSettled(combos.map(async ({ srv, lang }) => {
          const payload = await fetchAnimePayload(srv, target.anilistId, target.targetEp, lang);
          if (!payload) return;

          const rawSubs = [
            ...(Array.isArray(payload.subtitles) ? payload.subtitles : []),
            ...(Array.isArray(payload.tracks) ? payload.tracks : []),
          ];
          for (const sub of rawSubs) {
            const su = sub && String(sub.url || sub.file || '').trim();
            if (!su || !/^https?:\/\//i.test(su) || /thumbnails\.vtt/i.test(su)) continue;
            const sLang = cleanTitle(String(sub.label || sub.lang || sub.language || 'English').replace(/\s+\d+$/, ''));
            if (!sLang || seenSubs.has(sLang.toLowerCase())) continue;
            seenSubs.add(sLang.toLowerCase());
            subtitles.push({ id: `vn-${subtitles.length}`, url: su, lang: sLang });
          }

          const srcList = (Array.isArray(payload.sources) && payload.sources.length)
            ? payload.sources
            : (Array.isArray(payload.multiSrc) ? payload.multiSrc : []);
          const first = srcList.find((x) => x && (x.url || x.file));
          if (!first) return;
          const rawUrl = String(first.url || first.file).trim().replace(/\s+/g, '');
          if (!/^https?:\/\//i.test(rawUrl)) return;

          const ref = first.referer || srv.defaultReferer;
          const hdrs = { 'User-Agent': USER_AGENT, Referer: ref };
          const cand = {
            server: srv.displayName,
            url: rawUrl,
            rawUrl,
            relPath: '',
            isRel: false,
            rrIdx: rrIdx++,
            quality: detectQuality(first.quality || ''),
            audio: lang === 'dub' ? 'English' : 'Japanese',
            type: 'hls',
            headers: hdrs,
            rawHeaders: hdrs,
            playlistText: '',
            totalBytes: 0,
          };
          totalCandidates++;
          const left = Math.max(900, Math.min(2500, totalBudget - (Date.now() - t0)));
          const res = await probeCandidate(cand, left);
          finishedProbes++;
          if (!res) return;
          if (res.playlistText) cand.playlistText = res.playlistText;
          if (res.totalBytes) cand.totalBytes = res.totalBytes;
          verified.push(cand);
        }));
      })()
    : Promise.resolve();

  const origLang = cleanTitle((meta && meta.originalLanguage) || info.originalLanguage || '');
  // Pipeline each server directly into candidate probing as soon as it responds
  const serverAndProbeJobs = Promise.allSettled([
    animeAndProbeJob,
    ...SERVERS.map(async (server) => {
    const payload = await fetchServerPayload(server, info.tmdbId, mt, se, ep);
    if (!payload) return;

    const rawSubs = [
      ...(Array.isArray(payload.subtitles) ? payload.subtitles : []),
      ...((payload.data && payload.data.stream && Array.isArray(payload.data.stream.captions)) ? payload.data.stream.captions : []),
    ];
    for (const sub of rawSubs) {
      const suRaw = sub && (sub.url || sub.file);
      if (!suRaw) continue;
      const lang = cleanTitle(String(sub.lang || sub.language || sub.label || 'English').replace(/\s+\d+$/, ''));
      if (!lang || seenSubs.has(lang.toLowerCase())) continue;
      seenSubs.add(lang.toLowerCase());
      const su = String(suRaw).trim();
      const absUrl = /^https?:\/\//i.test(su)
        ? su
        : `${VIDRIFT_WORKERS[0]}${su.startsWith('/') ? '' : '/'}${su}`;
      subtitles.push({ id: `vn-${subtitles.length}`, url: absUrl, lang });
    }

    const entries = extractEntries(payload).slice(0, 8);
    const localCands = [];
    for (const entry of entries) {
      if (!entry.url || /\/embed[\/.]|embed\.php/i.test(entry.url)) continue;

      const lang = normLang(entry.language, origLang);
      const q = detectQuality(`${entry.qualityHint} ${entry.url}`);
      const isRel = !/^https?:\/\//i.test(entry.url);
      const cleanHdrs = sanitizeHeaders(entry.headers);

      // Delta (IP-locked token) & Hexa/Zeta/Sigma always proxy via VidNest HLS proxies
      const mustProxy = !isRel && (
        server.type === 'delta' || server.type === 'hexa' || server.type === 'zeta' || server.type === 'sigma'
      );
      let finalUrl = entry.url;
      let finalHdrs = cleanHdrs;
      if (mustProxy) {
        const pIdx = (server.type === 'hexa' || server.type === 'zeta') ? (rrIdx++ % 2) : rrIdx++;
        finalUrl = proxyWrapUrl(entry.url, cleanHdrs, pIdx);
        finalHdrs = { 'User-Agent': USER_AGENT, Referer: REFERER };
      }

      localCands.push({
        server: server.displayName,
        url: finalUrl,
        rawUrl: entry.url,
        relPath: isRel ? entry.url : '',
        isRel,
        rrIdx: rrIdx++,
        quality: q,
        audio: lang,
        type: entry.type || (entry.url.includes('.mkv') || entry.url.includes('.mp4') ? 'mp4' : 'hls'),
        headers: finalHdrs,
        rawHeaders: entry.headers || {},
        playlistText: '',
        totalBytes: 0,
      });
    }

    if (!localCands.length) return;
    totalCandidates += localCands.length;
    await Promise.allSettled(localCands.map(async (c) => {
      const left = Math.max(900, Math.min(2600, totalBudget - (Date.now() - t0)));
      const res = await probeCandidate(c, left);
      finishedProbes++;
      if (!res) return;
      if (res.playlistText) c.playlistText = res.playlistText;
      if (res.totalBytes) c.totalBytes = res.totalBytes;
      verified.push(c);
    }));
  }),
  ]);

  const remWait = Math.max(1200, totalBudget - (Date.now() - t0));
  const [, runtimeMin] = await Promise.all([
    Promise.race([serverAndProbeJobs, new Promise((r) => setTimeout(r, remWait))]),
    runtimePromise,
  ]);

  const subOrder = ['english', 'hindi', 'bengali', 'urdu', 'arabic', 'spanish', 'french', 'portuguese'];
  subtitles.sort((a, b) => {
    const ia = subOrder.findIndex(x => a.lang.toLowerCase().includes(x));
    const ib = subOrder.findIndex(x => b.lang.toLowerCase().includes(x));
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const topSubs = subtitles.slice(0, 15);

  const byGroup = new Map();
  for (const c of verified) {
    const mInfo = parseMasterInfo(c.playlistText);
    if (c.quality === 'Auto' && mInfo.tier) c.quality = mInfo.tier;
    const estBytes = c.totalBytes || (mInfo.bandwidth && runtimeMin ? (mInfo.bandwidth * runtimeMin * 60) / 8 : 0);
    c.size = fmtSize(estBytes);
    c.bytes = estBytes;

    const gk = `${c.server}|${c.audio.toLowerCase()}`;
    const prev = byGroup.get(gk);
    const qNum = Number(c.quality) || 0;
    const prevQ = prev ? (Number(prev.quality) || 0) : -1;
    if (!prev || qNum > prevQ || (qNum === prevQ && c.bytes > prev.bytes)) {
      byGroup.set(gk, c);
    }
  }

  const audioList = [...new Set([...byGroup.values()].map(x => x.audio))];
  const seenUrl = new Set();
  const streams = [];
  for (const c of byGroup.values()) {
    if (seenUrl.has(c.url)) continue;
    seenUrl.add(c.url);
    streams.push({
      url: c.url,
      quality: c.quality,
      audio: c.audio,
      audioList,
      size: c.size,
      server: c.server,
      type: c.type,
      headers: c.headers,
      subtitles: topSubs,
    });
  }

  const origCmp = origLang || 'Original';
  streams.sort((a, b) => {
    const qd = (Number(b.quality) || 0) - (Number(a.quality) || 0);
    if (qd) return qd;
    if (a.audio === origCmp && b.audio !== origCmp) return -1;
    if (b.audio === origCmp && a.audio !== origCmp) return 1;
    return a.server.localeCompare(b.server);
  });

  const isPartial = finishedProbes < totalCandidates;
  const result = {
    streams,
    title: info.title,
    year: info.year,
    ms: Date.now() - t0,
    note: streams.length ? (isPartial ? 'partial-probe' : '') : 'empty',
    _partial: isPartial,
  };
  if (RC.size >= 200 && !RC.has(ck)) RC.delete(RC.keys().next().value);
  RC.set(ck, { at: Date.now(), res: result });
  return result;
}

module.exports = { resolve, toTmdb, normLang, SERVERS, ANIME_SERVERS, USER_AGENT, REFERER };
