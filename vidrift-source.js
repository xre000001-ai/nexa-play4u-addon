'use strict';
/* vidrift-source.js — Full VidRift (https://vidrift.net / https://embed.vidrift.net) source
 * Supports all VidRift servers & sub-servers:
 *   bigbang, bigbang 2 (bigbangFallback), atlas, orion, vela, titan, evion, vexon, selfhost,
 *   prime, turbo, cine, comet, saturn, mars, vega, quasar, night, star, earth,
 *   plus dedicated anime servers: anime (Sub) & animedub (Dub) via AniList ID resolution.
 * STRICTLY EXCLUDES `lyra` per standing user constraint.
 */

const POOL = (() => { try { return require('./p4u-pool'); } catch { return null; } })();

const VIDRIFT_HOME = 'https://vidrift.net';
const EMBED_BASE = (process.env.VIDRIFT_EMBED_BASE || 'https://embed.vidrift.net').replace(/\/+$/, '');
const SEVEN_MOVIES_BASE = (process.env.SEVEN_MOVIES_BASE || 'https://7movies.la').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REF = `${VIDRIFT_HOME}/`;

// Strictly exclude `lyra`
const EXCLUDED_SERVERS = new Set(['lyra']);

const MAIN_SERVERS = [
  'bigbang',
  'orion',
  'vela',
  'titan',
  'atlas',
  'evion',
  'vexon',
  'selfhost',
  'prime',
  'turbo',
  'cine',
  'comet',
  'saturn',
  'mars',
  'vega',
  'quasar',
  'night',
  'star',
  'earth',
].filter((s) => !EXCLUDED_SERVERS.has(s));

const ANIME_SERVERS = ['anime', 'animedub', 'bigbang', 'orion', 'vela', 'titan', 'atlas', 'evion']
  .filter((s) => !EXCLUDED_SERVERS.has(s));

const SERVER_LABELS = {
  bigbang: 'BigBang',
  bigbang2: 'BigBang 2',
  atlas: 'Atlas',
  orion: 'Orion',
  vela: 'Vela',
  titan: 'Titan',
  evion: 'Evion',
  vexon: 'Vexon',
  selfhost: 'SelfHost',
  anime: 'Anime',
  animedub: 'Anime Dub',
  prime: 'Prime',
  turbo: 'Turbo',
  cine: 'Cine',
  comet: 'Comet',
  saturn: 'Saturn',
  mars: 'Mars',
  vega: 'Vega',
  quasar: 'Quasar',
  night: 'Night',
  star: 'Star',
  earth: 'Earth',
};

const _cache = new Map();
const _anilistCache = new Map();
const CACHE_TTL = 4 * 60 * 1000;

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function isExcludedServer(srv) {
  return EXCLUDED_SERVERS.has(String(srv || '').trim().toLowerCase());
}

function serverLabel(srv) {
  const k = String(srv || '').trim().toLowerCase();
  return SERVER_LABELS[k] || (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'VidRift');
}

function isCfBlocked(status, body) {
  if (status === 403 || status === 503) {
    const s = String(body || '').slice(0, 1200);
    if (/Attention Required|Just a moment|cf-browser-verification|Cloudflare|unable to access/i.test(s)) return true;
  }
  return false;
}

async function fetchPageSmart(url, hdrs = {}, timeoutMs = 4500, validator = null) {
  const fullHdrs = { 'User-Agent': UA, Accept: '*/*', ...hdrs };
  const okCheck = (st, body) => {
    if (st < 200 || st >= 400 || !body || isCfBlocked(st, body)) return false;
    return validator ? validator(body) : true;
  };

  const directP = fetch(url, {
    headers: fullHdrs,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.min(timeoutMs, 3200)),
  }).then(async (r) => {
    const body = await r.text();
    if (!okCheck(r.status, body)) throw new Error(`vr-direct-${r.status}`);
    return { status: r.status, body, via: 'direct' };
  });

  const proxyP = (POOL && typeof POOL.praise === 'function')
    ? POOL.praise(url, {
        headers: fullHdrs,
        timeoutMs: Math.min(timeoutMs, 4200),
        validate: (r) => r && okCheck(r.status, String(r.body || '')),
      }).then((r) => {
        if (!r) throw new Error('vr-px-null');
        const body = String(r.body || '');
        if (!okCheck(r.status, body)) throw new Error(`vr-px-${r.status}`);
        return { status: r.status, body, via: r.px || 'proxy' };
      })
    : Promise.reject(new Error('vr-nopool'));

  try {
    return await Promise.any([directP, proxyP]);
  } catch {
    return null;
  }
}

function parseEmbedMeta(html) {
  const m = /embedMeta\s*=\s*(\{[\s\S]*?\})\s*;/.exec(String(html || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function extractQualityNum(text) {
  const m = /\b(2160|1440|1080|720|480|360)\s*p?\b/i.exec(String(text || ''));
  if (m) return m[1];
  if (/\b(?:4k|uhd)\b/i.test(String(text || ''))) return '2160';
  return '';
}

function normalizeAudioLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/original/i.test(s)) return 'Original';
  if (/hindi/i.test(s)) return 'Hindi';
  if (/english|\beng\b/i.test(s)) return 'English';
  if (/tamil/i.test(s)) return 'Tamil';
  if (/telugu/i.test(s)) return 'Telugu';
  if (/bengali|bangla/i.test(s)) return 'Bengali';
  if (/japanese|\bjpn\b/i.test(s)) return 'Japanese';
  if (/korean/i.test(s)) return 'Korean';
  if (/spanish/i.test(s)) return 'Spanish';
  if (/french/i.test(s)) return 'French';
  if (/german/i.test(s)) return 'German';
  return s.replace(/\s+/g, ' ').slice(0, 28);
}

function isLikelyAnime(meta) {
  if (!meta) return false;
  if (meta.isAnime) return true;
  const genres = Array.isArray(meta.genres) ? meta.genres.map((g) => String(g).toLowerCase()) : [];
  const orig = String(meta.originalLanguage || '').toLowerCase();
  if (genres.some((g) => g.includes('anime'))) return true;
  if (genres.some((g) => g.includes('animation')) && (orig === 'ja' || orig === 'japanese' || orig === 'zh' || orig === 'chinese')) return true;
  return false;
}

async function resolveAnilistId(meta, timeoutMs = 2600) {
  if (!meta || !meta.title) return null;
  const key = `${meta.title}|${meta.year || ''}|${meta.type || ''}`;
  const hit = _anilistCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.id;

  try {
    const query = `query ($search: String) {
      Page(perPage: 5) {
        media(search: $search, type: ANIME) {
          id
          title { romaji english native }
          seasonYear
          format
        }
      }
    }`;
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ query, variables: { search: meta.title } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const list = (j && j.data && j.data.Page && j.data.Page.media) || [];
    const wantNorm = String(meta.title).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const wantYr = Number(meta.year) || 0;
    let best = null;
    let bestScore = -1;
    for (const item of list) {
      const titles = [item.title && item.title.english, item.title && item.title.romaji].filter(Boolean);
      let sc = 0;
      for (const t of titles) {
        const tn = String(t).toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (tn === wantNorm) sc = Math.max(sc, 100);
        else if (tn.includes(wantNorm) || wantNorm.includes(tn)) sc = Math.max(sc, 60);
      }
      if (wantYr && item.seasonYear && Math.abs(item.seasonYear - wantYr) <= 1) sc += 15;
      if (sc > bestScore) { bestScore = sc; best = item; }
    }
    const id = best && bestScore >= 60 ? String(best.id) : null;
    trimMap(_anilistCache, 400);
    _anilistCache.set(key, { at: Date.now(), id });
    return id;
  } catch {
    return null;
  }
}

function buildBakedStreamsFromMeta(embedMeta, baseMeta) {
  const out = [];
  if (!embedMeta || typeof embedMeta !== 'object') return out;
  const lang = normalizeAudioLabel(baseMeta && baseMeta.originalLanguage) || 'Original';
  const mapSubs = (arr) => (Array.isArray(arr) ? arr : [])
    .filter((s) => s && s.url && /^https?:\/\//i.test(s.url))
    .slice(0, 24)
    .map((s, i) => ({ id: `vr-sub-${i}`, url: s.url, lang: String(s.language || s.lang || 'eng').toLowerCase().slice(0, 3) || 'eng' }));

  const bbSubs = mapSubs(embedMeta.bigbangSubtitles);
  const pushBaked = (url, srvKey, srvName, typeHint = 'hls', subs = []) => {
    if (!url || !/^https?:\/\//i.test(url) || isExcludedServer(srvKey)) return;
    const isMp4 = typeHint === 'mp4' || (/\.mp4(?:$|[?#])/i.test(url) && !/\.m3u8/i.test(url));
    out.push({
      url,
      type: isMp4 ? 'mp4' : 'hls',
      quality: extractQualityNum(url) || '1080',
      audio: srvKey === 'animedub' ? 'English' : (srvKey === 'anime' ? 'Japanese' : lang),
      server: srvName,
      needsProxy: !isMp4,
      headers: { 'User-Agent': UA, Referer: `${EMBED_BASE}/`, Origin: EMBED_BASE },
      ...(subs.length ? { subtitles: subs } : {}),
    });
  };

  if (embedMeta.bigbangUrl) pushBaked(embedMeta.bigbangUrl, 'bigbang', 'BigBang', 'hls', bbSubs);
  if (embedMeta.bigbangFallback) pushBaked(embedMeta.bigbangFallback, 'bigbang2', 'BigBang 2', 'hls', bbSubs);
  if (embedMeta.evionUrl) pushBaked(embedMeta.evionUrl, 'evion', 'Evion', 'hls');
  if (embedMeta.vexonUrl) pushBaked(embedMeta.vexonUrl, 'vexon', 'Vexon', 'hls');
  if (embedMeta.selfhostUrl) pushBaked(embedMeta.selfhostUrl, 'selfhost', 'SelfHost', embedMeta.selfhostKind === 'mp4' ? 'mp4' : 'hls');

  if (Array.isArray(embedMeta.orionStreams)) {
    for (const s of embedMeta.orionStreams) {
      if (!s || !(s.url || s.proxyUrl)) continue;
      const lbl = String(s.name || s.label || '');
      const dub = lbl.includes('·') ? lbl.split('·')[1] : '';
      pushBaked(s.url || s.proxyUrl, 'orion', 'Orion', s.type || 'hls');
      if (out.length && dub) out[out.length - 1].audio = normalizeAudioLabel(dub) || lang;
    }
  }
  return out;
}

async function queryEmbedSource(pathType, token, provider, parentHost, timeoutMs, fallbackLang, defaultSubs = []) {
  if (isExcludedServer(provider)) return [];
  const u = `${EMBED_BASE}/api/source/${pathType}?token=${encodeURIComponent(token)}&provider=${encodeURIComponent(provider)}&parent=${encodeURIComponent(parentHost)}&nofallback=1`;
  const r = await fetchPageSmart(u, {
    Referer: `${EMBED_BASE}/embed2/play`,
    Origin: EMBED_BASE,
    Accept: 'application/json, text/plain, */*',
  }, timeoutMs, (b) => {
    try {
      const j = JSON.parse(b);
      return !!(j && Array.isArray(j.streams));
    } catch { return false; }
  });
  if (!r) return [];
  let j;
  try { j = JSON.parse(r.body); } catch { return []; }
  if (!j || !Array.isArray(j.streams) || !j.streams.length) return [];

  const effProv = String(j.provider || provider || '').toLowerCase();
  if (isExcludedServer(effProv)) return [];
  const srvName = serverLabel(effProv);

  const subs = (Array.isArray(j.subtitles) ? j.subtitles : defaultSubs)
    .filter((s) => s && s.url && /^https?:\/\//i.test(s.url))
    .slice(0, 24)
    .map((s, i) => ({ id: `vr-${effProv}-sub-${i}`, url: s.url, lang: String(s.language || s.lang || 'eng').toLowerCase().slice(0, 3) || 'eng' }));

  const out = [];
  for (const s of j.streams) {
    const rawUrl = (s && (s.url || s.proxyUrl)) || '';
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    const itemProv = String((s && s.provider) || effProv).toLowerCase();
    if (isExcludedServer(itemProv)) continue;
    const lbl = String((s && (s.name || s.label)) || '');
    const dub = lbl.includes('·') ? lbl.split('·')[1] : '';
    const q = extractQualityNum(lbl) || extractQualityNum(rawUrl) || (Array.isArray(s && s.rungs) && s.rungs[0] ? String(s.rungs[0].height || '') : '') || '1080';
    const isMp4 = (s && s.type === 'mp4') || (/\.mp4(?:$|[?#])/i.test(rawUrl) && !/\.m3u8/i.test(rawUrl));
    const audio = itemProv === 'animedub'
      ? 'English'
      : (itemProv === 'anime' ? 'Japanese' : (normalizeAudioLabel(dub) || fallbackLang || 'Original'));
    out.push({
      url: rawUrl,
      type: isMp4 ? 'mp4' : 'hls',
      quality: q,
      audio,
      server: serverLabel(itemProv) || srvName,
      needsProxy: !isMp4,
      headers: { 'User-Agent': UA, Referer: `${EMBED_BASE}/`, Origin: EMBED_BASE },
      ...(subs.length ? { subtitles: subs } : {}),
    });
  }
  return out;
}

async function resolveSevenMoviesDownloads(tmdbId, isTv, season, episode, fallbackLang, timeoutMs) {
  const watchUrl = isTv ? `${SEVEN_MOVIES_BASE}/tv/${tmdbId}/watch` : `${SEVEN_MOVIES_BASE}/movie/${tmdbId}/watch`;
  const dlUrl = `${SEVEN_MOVIES_BASE}/api/downloads?id=${encodeURIComponent(tmdbId)}&type=${isTv ? 'tv' : 'movie'}${isTv ? `&season=${Number(season) || 1}&episode=${Number(episode) || 1}` : ''}`;
  try {
    const r = await fetch(dlUrl, {
      headers: { 'User-Agent': UA, Referer: watchUrl, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(3800, timeoutMs)),
    });
    if (!r.ok) return [];
    const j = await r.json().catch(() => null);
    const rows = Array.isArray(j && j.rows) ? j.rows.filter((rw) => rw && (rw.token || rw.t) && !rw.gone).slice(0, 8) : [];
    if (!rows.length) return [];

    const resolved = await Promise.all(rows.map(async (rw) => {
      try {
        const tok = rw.token || rw.t;
        const fr = await fetch(`${SEVEN_MOVIES_BASE}/api/downloads/file?t=${encodeURIComponent(tok)}`, {
          headers: { 'User-Agent': UA, Referer: watchUrl, Origin: SEVEN_MOVIES_BASE },
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.min(4000, timeoutMs)),
        });
        const loc = fr.headers && fr.headers.get('location');
        let fileUrl = loc && /^https?:\/\//i.test(loc) ? loc : '';
        if (!fileUrl && fr.ok) {
          const fj = await fr.json().catch(() => null);
          if (fj && fj.url && /^https?:\/\//i.test(fj.url)) fileUrl = fj.url;
        }
        if (!fileUrl) return null;
        const q = extractQualityNum(rw.quality || rw.file || fileUrl) || '1080';
        const langs = Array.isArray(rw.languages) ? rw.languages.filter(Boolean) : [];
        const audio = langs.length === 1 ? langs[0] : (langs.length === 2 ? 'Dual Audio' : (langs.length > 2 ? 'Multi Audio' : (fallbackLang || 'Original')));
        const srv = rw.source && !isExcludedServer(rw.source) ? `BigBang (${rw.source})` : 'BigBang';
        return {
          url: fileUrl,
          type: /\.mp4(?:$|[?#])/i.test(fileUrl) ? 'mp4' : 'mkv',
          quality: q,
          audio,
          audioList: langs.length ? langs : [audio],
          size: rw.size || '',
          server: srv,
          needsProxy: false,
          headers: { 'User-Agent': UA, Referer: `${SEVEN_MOVIES_BASE}/` },
        };
      } catch { return null; }
    }));
    return resolved.filter(Boolean);
  } catch {
    return [];
  }
}

async function resolve(arg) {
  const { id, type, season, episode, meta, deadlineMs } = arg || {};
  const t0 = Date.now();
  const rem = () => Math.max(900, (deadlineMs || (t0 + 9500)) - Date.now() - 120);

  const tmdbId = String((meta && meta.tmdbId) || (String(id || '').replace(/^tmdb:?/i, '')) || '').trim();
  if (!/^\d+$/.test(tmdbId)) return { streams: [], note: 'vr-no-tmdb' };

  const isTv = type === 'tv' || type === 'series';
  const sNum = Number(season) || 1;
  const eNum = Number(episode) || 1;
  const ck = `${tmdbId}|${isTv ? `tv:${sNum}:${eNum}` : 'mv'}`;
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.res;

  const fallbackLang = normalizeAudioLabel(meta && meta.originalLanguage) || 'Original';
  const animeFlag = isLikelyAnime(meta);

  // Start downloads + anime ID resolution + main embed page in parallel
  const dlP = resolveSevenMoviesDownloads(tmdbId, isTv, sNum, eNum, fallbackLang, Math.min(4800, rem()));
  const anilistP = animeFlag ? resolveAnilistId(meta, Math.min(2500, rem())).catch(() => null) : Promise.resolve(null);

  const pathType = isTv ? `tv/${tmdbId}/${sNum}/${eNum}` : `movie/${tmdbId}`;
  const embedPageUrl = `${EMBED_BASE}/embed/${pathType}`;
  const embedTask = (async () => {
    const page = await fetchPageSmart(embedPageUrl, { Referer: REF }, Math.min(5200, rem()), (b) => b.includes('embedMeta') || b.includes('playbackToken'));
    let embedMeta = page ? parseEmbedMeta(page.body) : null;
    let activePath = pathType;

    // If no embedMeta yet, try /api/boot directly via smart proxy race
    if (!embedMeta || !embedMeta.playbackToken) {
      const boot = await fetchPageSmart(`${EMBED_BASE}/api/boot/${pathType}`, {
        'x-embed-parent': VIDRIFT_HOME,
        Referer: `${EMBED_BASE}/embed2/play`,
        Origin: EMBED_BASE,
        Accept: 'application/json',
      }, Math.min(4500, rem()), (b) => b.includes('playbackToken') || b.includes('meta'));
      if (boot) {
        try {
          const bj = JSON.parse(boot.body);
          if (bj && bj.meta) embedMeta = bj.meta;
        } catch {}
      }
    }

    const streams = buildBakedStreamsFromMeta(embedMeta, meta);
    const token = embedMeta && embedMeta.playbackToken;
    const parentHost = (embedMeta && embedMeta.parent) || 'vidrift.net';

    if (token && rem() >= 1800) {
      const serverList = animeFlag ? ANIME_SERVERS : MAIN_SERVERS.slice(0, 12);
      const resList = await Promise.allSettled(
        serverList.map((prov) => queryEmbedSource(activePath, token, prov, parentHost, Math.min(4200, rem()), fallbackLang))
      );
      for (const r of resList) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) streams.push(...r.value);
      }
    }
    return streams;
  })();

  // Dedicated anime servers via AniList embed/boot if this is an anime title
  const animeTask = (async () => {
    const anilistId = await anilistP;
    if (!anilistId || rem() < 1800) return [];
    const aPath = `anilist/${anilistId}/${eNum}`;
    const aBoot = await fetchPageSmart(`${EMBED_BASE}/api/boot/${aPath}`, {
      'x-embed-parent': VIDRIFT_HOME,
      Referer: `${EMBED_BASE}/embed2/play`,
      Origin: EMBED_BASE,
      Accept: 'application/json',
    }, Math.min(3800, rem()), (b) => b.includes('playbackToken') || b.includes('meta'));
    if (!aBoot) return [];
    let aMeta = null;
    try { aMeta = JSON.parse(aBoot.body).meta; } catch {}
    if (!aMeta) return [];
    const out = buildBakedStreamsFromMeta(aMeta, meta);
    if (aMeta.playbackToken && rem() >= 1400) {
      const aProvs = ['anime', 'animedub', 'bigbang'].filter((p) => !isExcludedServer(p));
      const resList = await Promise.allSettled(
        aProvs.map((prov) => queryEmbedSource(aPath, aMeta.playbackToken, prov, aMeta.parent || 'vidrift.net', Math.min(3600, rem()), fallbackLang))
      );
      for (const r of resList) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) out.push(...r.value);
      }
    }
    return out;
  })();

  const [dlStreams, emStreams, anStreams] = await Promise.all([dlP, embedTask, animeTask]);
  const combined = [...emStreams, ...anStreams, ...dlStreams];

  // Dedupe by URL and enforce strict lyra exclusion
  const seen = new Set();
  const deduped = [];
  for (const s of combined) {
    if (!s || !s.url || seen.has(s.url)) continue;
    if (isExcludedServer(s.server)) continue;
    seen.add(s.url);
    deduped.push(s);
  }

  // Sort highest resolution first, keeping BigBang/Orion/Vela/Titan/Atlas/Anime high
  deduped.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));

  const res = {
    streams: deduped,
    title: (meta && meta.title) || '',
    year: String((meta && meta.year) || ''),
    note: deduped.length ? `vr:${deduped.length}` : 'vr-empty',
  };
  if (deduped.length) {
    trimMap(_cache, 200);
    _cache.set(ck, { at: Date.now(), res });
  }
  return res;
}

module.exports = {
  UA,
  REF,
  VIDRIFT_HOME,
  EMBED_BASE,
  SEVEN_MOVIES_BASE,
  EXCLUDED_SERVERS,
  MAIN_SERVERS,
  ANIME_SERVERS,
  isExcludedServer,
  serverLabel,
  parseEmbedMeta,
  buildBakedStreamsFromMeta,
  resolveAnilistId,
  resolve,
};
