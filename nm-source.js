#!/usr/bin/env node
/* nm-source.js — NetMirror (net79.cc / Soryn) provider for nexa-play4u-addon
 * Ported cleanly from https://codeberg.org/eclipsia/nuvio-plugin (providers/soryn.js)
 * with fixes for upstream `language`/`quality` typos, 480p/360p support, IMDb->TMDB
 * mapping, direct subtitle URL unwrapping, and bounded timeouts for Stremio addons.
 */
'use strict';

const BASE = (process.env.NM_BASE || 'https://net78.cc').replace(/\/+$/, '');
const REF = 'https://h5.aoneroom.com/';
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36';
const TMDB_KEY = process.env.TMDB_KEY || '439c478a771f35c05022f9feabcca01c';
const POOL = (() => { try { return require('./p4u-pool'); } catch (e) { return null; } })();

let LIVE_BASE = BASE;
let LIVE_BASE_AT = Date.now();
let LIVE_BASE_FLIGHT = null;

async function resolveLiveBase(force = false) {
  if (!force && LIVE_BASE_AT && Date.now() - LIVE_BASE_AT < 1800000) return LIVE_BASE;
  if (LIVE_BASE_FLIGHT) return LIVE_BASE_FLIGHT;
  LIVE_BASE_FLIGHT = (async () => {
    try {
      const r = await fetch(BASE + '/', {
        method: 'HEAD',
        headers: { 'user-agent': UA },
        redirect: 'manual',
        signal: AbortSignal.timeout(2200),
      });
      try { r.body && r.body.cancel && r.body.cancel(); } catch (_) {}
      const loc = r.headers.get('location') || '';
      if (loc && /^https?:\/\//i.test(loc)) {
        const origin = new URL(loc).origin.replace(/\/+$/, '');
        if (origin) LIVE_BASE = origin;
      }
      LIVE_BASE_AT = Date.now();
    } catch (_) {
      LIVE_BASE_AT = Date.now() - 1500000;
    }
    return LIVE_BASE;
  })().finally(() => { LIVE_BASE_FLIGHT = null; });
  return LIVE_BASE_FLIGHT;
}

function extractEmbedToken(html) {
  const m = /\bdata-et\s*=\s*["']([^"']+)["']/i.exec(String(html || ''));
  return m ? String(m[1]).trim() : '';
}

const API_H = {
  'user-agent': UA,
  referer: BASE + '/',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
};

const DUB_PRIORITY = [
  'bengali', 'hindi', 'english', 'arabic', 'tamil', 'telugu', 'malayalam', 'kannada',
  'urdu', 'punjabi', 'gujarati', 'marathi', 'odia', 'assamese', 'bhojpuri',
  'spanish', 'french', 'portuguese', 'russian', 'indonesian', 'tagalog', 'filipino',
  'japanese', 'korean', 'german', 'italian', 'turkish',
];

const LANG_NAME = {
  en: 'English', eng: 'English', hi: 'Hindi', hin: 'Hindi',
  bn: 'Bengali', ben: 'Bengali', bangla: 'Bengali',
  ta: 'Tamil', tam: 'Tamil', te: 'Telugu', tel: 'Telugu',
  ml: 'Malayalam', mal: 'Malayalam', kn: 'Kannada', kan: 'Kannada',
  mr: 'Marathi', mar: 'Marathi', gu: 'Gujarati', guj: 'Gujarati',
  pa: 'Punjabi', pan: 'Punjabi', ur: 'Urdu', urd: 'Urdu',
  ar: 'Arabic', ara: 'Arabic', fr: 'French', fra: 'French', fre: 'French',
  es: 'Spanish', spa: 'Spanish', esla: 'Spanish (Latino)',
  pt: 'Portuguese', por: 'Portuguese', ptbr: 'Portuguese (BR)',
  ru: 'Russian', rus: 'Russian', id: 'Indonesian', ind: 'Indonesian',
  tl: 'Tagalog', tgl: 'Tagalog', fil: 'Filipino',
  ja: 'Japanese', jpn: 'Japanese', ko: 'Korean', kor: 'Korean',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese',
  de: 'German', deu: 'German', ger: 'German', it: 'Italian', ita: 'Italian',
  tr: 'Turkish', tur: 'Turkish', th: 'Thai', tha: 'Thai',
  vi: 'Vietnamese', vie: 'Vietnamese', ku: 'Kurdish', kur: 'Kurdish',
  fa: 'Persian', per: 'Persian', fas: 'Persian',
};

const ISO2_TO_3 = {
  en: 'eng', hi: 'hin', bn: 'ben', ta: 'tam', te: 'tel', ml: 'mal', kn: 'kan',
  mr: 'mar', gu: 'guj', pa: 'pan', ur: 'urd', ar: 'ara', fr: 'fra', es: 'spa',
  pt: 'por', ru: 'rus', id: 'ind', tl: 'tgl', fil: 'fil', ja: 'jpn', ko: 'kor',
  zh: 'zho', de: 'deu', it: 'ita', tr: 'tur', th: 'tha', vi: 'vie', ku: 'kur',
  fa: 'fas', ms: 'msa', nl: 'nld', pl: 'pol', uk: 'ukr', ro: 'ron',
};

const IC = new Map();
const RC = new Map();

function cleanTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function getTier(res) {
  const n = parseInt(String(res || '').replace(/[^0-9]/g, ''), 10) || 0;
  if (n >= 2160 || n === 4) return '2160';
  if (n >= 1440) return '1440';
  if (n >= 1080) return '1080';
  if (n >= 720) return '720';
  if (n >= 480) return '480';
  if (n >= 360) return '360';
  return '';
}

function fmtSize(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return '';
  if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (b >= 1024 * 1024) return Math.round(b / (1024 * 1024)) + ' MB';
  return Math.round(b / 1024) + ' KB';
}

function normLang(raw) {
  const s = cleanTitle(raw).replace(/\s+(dub|sub|audio)$/i, '').trim();
  if (!s || /^default$/i.test(s) || /^original$/i.test(s)) return 'Original';
  const low = s.toLowerCase();
  if (LANG_NAME[low]) return LANG_NAME[low];
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function unwrapCaptionUrl(rawUrl, baseUrl) {
  if (!rawUrl) return '';
  let u = String(rawUrl).trim();
  if (u.startsWith('/')) u = (baseUrl || LIVE_BASE || BASE) + u;
  try {
    const parsed = new URL(u);
    if (parsed.pathname.includes('/api/proxy/video')) {
      const inner = parsed.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) return inner;
    }
    return parsed.toString();
  } catch (e) {
    return u;
  }
}

function extractSubtitles(data, baseUrl) {
  const captions = Array.isArray(data && data.captions) ? data.captions : [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < captions.length; i++) {
    const c = captions[i];
    if (!c || !c.url) continue;
    const url = unwrapCaptionUrl(c.url, baseUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const code = String(c.lang || c.name || 'en').toLowerCase().split(/[-_]/)[0];
    const lang3 = ISO2_TO_3[code] || (code.length === 3 ? code : 'und');
    out.push({
      id: 'nm-' + code + '-' + i,
      lang: lang3,
      url,
    });
  }
  return out;
}

function headersFor(url) {
  let ref = (LIVE_BASE || BASE) + '/';
  try { ref = new URL(url).origin + '/'; } catch (_) {}
  return Object.assign({}, API_H, { referer: ref });
}

async function fetchDirect(url, ms, isJson) {
  const r = await fetch(url, { headers: headersFor(url), redirect: 'follow', signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    const err = new Error('HTTP ' + r.status);
    err.status = r.status;
    throw err;
  }
  return isJson ? await r.json() : await r.text();
}

async function fetchViaPool(url, ms, isJson) {
  if (!POOL || !POOL.okNodes || !POOL.proxyFetch) throw new Error('no-pool');
  const nodes = POOL.okNodes();
  if (!nodes.length) throw new Error('empty-pool');
  const picks = [];
  const step = Math.max(1, Math.floor(nodes.length / 4));
  const off = Math.floor(Math.random() * Math.min(4, nodes.length));
  for (let i = 0; i < 3 && (off + i * step) < nodes.length; i++) {
    picks.push(nodes[off + i * step].px);
  }
  if (!picks.length) picks.push(nodes[0].px);
  const h = headersFor(url);
  return Promise.any(picks.map(async (px) => {
    const pr = await POOL.proxyFetch(px, url, { ms, ua: UA, headers: h });
    if (!pr || pr.status !== 200 || !pr.body || !pr.body.length) {
      throw new Error('px-' + (pr ? pr.status : 0));
    }
    const txt = pr.body.toString('utf8');
    return isJson ? JSON.parse(txt) : txt;
  }));
}

async function fetchWithPool(url, ms = 2800, attempts = 2, isJson = true) {
  const isSiteUrl = url.startsWith(BASE) || url.startsWith(LIVE_BASE);
  const hasPool = isSiteUrl && POOL && POOL.okNodes && POOL.proxyFetch && POOL.okNodes().length > 0;
  if (hasPool) {
    const tStart = Date.now();
    const totalMs = Math.max(1200, ms);
    return new Promise((resolve, reject) => {
      let settled = false;
      let directDone = false;
      let poolStarted = false;
      let poolDone = false;
      let timer = null;
      let lastErr = null;
      const doneOk = (v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(v);
      };
      const maybeFail = () => {
        if (settled) return;
        if (directDone && (!hasPool || (poolStarted && poolDone))) {
          settled = true;
          if (timer) clearTimeout(timer);
          reject(lastErr || new Error('fetchWithPool failed'));
        }
      };
      const startPool = () => {
        if (settled || poolStarted) return;
        poolStarted = true;
        if (timer) { clearTimeout(timer); timer = null; }
        const rem = totalMs - (Date.now() - tStart);
        if (rem < 500) {
          poolDone = true;
          return maybeFail();
        }
        fetchViaPool(url, rem, isJson).then(doneOk, (e) => {
          lastErr = lastErr || e;
          poolDone = true;
          maybeFail();
        });
      };
      timer = setTimeout(startPool, Math.min(550, Math.floor(totalMs * 0.35)));
      fetchDirect(url, totalMs, isJson).then(doneOk, (e) => {
        lastErr = e;
        directDone = true;
        if (e && (e.status === 404 || e.status === 400)) {
          settled = true;
          if (timer) clearTimeout(timer);
          return reject(e);
        }
        startPool();
      });
    });
  }

  let lastErr = null;
  const deadline = Date.now() + Math.max(ms, ms * 1.35);
  for (let a = 0; a < attempts; a++) {
    const left = deadline - Date.now();
    if (left < 500) break;
    const perTry = a === 0 ? Math.min(ms, left) : Math.min(1800, left);
    try {
      return await fetchDirect(url, perTry, isJson);
    } catch (e) {
      lastErr = e;
      if (e && (e.status === 404 || e.status === 400)) break;
    }
  }
  throw lastErr || new Error('fetchWithPool failed');
}

function fetchJson(url, ms = 2800, attempts = 2) {
  return fetchWithPool(url, ms, attempts, true);
}

function fetchText(url, ms = 2400, attempts = 1) {
  return fetchWithPool(url, ms, attempts, false);
}

async function toTmdb(id, type) {
  const raw = String(id || '').trim();
  if (/^\d+$/.test(raw)) return { tmdbId: raw, title: '', year: '' };
  const tm = raw.match(/^tmdb:?(\d+)$/i);
  if (tm) return { tmdbId: tm[1], title: '', year: '' };
  if (!/^tt\d+$/i.test(raw)) return { tmdbId: '', title: '', year: '' };

  const ck = raw + ':' + type;
  const hit = IC.get(ck);
  if (hit && Date.now() - hit.at < 3600000) return hit.val;

  let val = { tmdbId: '', title: '', year: '' };
  try {
    const j = await fetchJson(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(raw)}?api_key=${TMDB_KEY}&external_source=imdb_id`,
      2800
    );
    const list = type === 'tv'
      ? [...(j.tv_results || []), ...(j.movie_results || [])]
      : [...(j.movie_results || []), ...(j.tv_results || [])];
    if (list[0] && list[0].id) {
      const d = list[0];
      const origIso = String(d.original_language || '').trim().toLowerCase();
      val = {
        tmdbId: String(d.id),
        title: cleanTitle(d.title || d.name || ''),
        year: String(d.release_date || d.first_air_date || '').slice(0, 4),
        originalLanguage: LANG_NAME[origIso] || '',
      };
    }
  } catch (e) { }

  if (IC.size >= 1000 && !IC.has(ck)) IC.delete(IC.keys().next().value);
  IC.set(ck, { at: Date.now(), val });
  return val;
}

function selectDubVariants(variants) {
  if (!Array.isArray(variants) || !variants.length) return [];
  const seen = new Set();
  const dubs = [];
  for (const v of variants) {
    if (!v || !v.dubSubjectId || v.isOriginal) continue;
    const rawLang = cleanTitle(v.language || '');
    if (!rawLang || /^default$/i.test(rawLang)) continue;
    const m = rawLang.match(/^(.*)\s+dub$/i);
    if (!m) continue; // skip "* sub" entries to avoid duplicate original-audio streams
    const label = normLang(m[1]);
    if (seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    dubs.push({ variant: v, label });
  }
  dubs.sort((a, b) => {
    const ia = DUB_PRIORITY.indexOf(a.label.toLowerCase());
    const ib = DUB_PRIORITY.indexOf(b.label.toLowerCase());
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  return dubs.slice(0, Number(process.env.NM_MAX_DUBS || 18));
}

function collectFromEmbed(data, label, audioList, subtitles, byKey) {
  if (!data || !data.ok || data.noSource) return;
  const list = Array.isArray(data.streams) && data.streams.length
    ? data.streams
    : (data.mp4 ? [{ url: data.mp4, resolution: data.resolution || 1080, size: 0 }] : []);

  for (const s of list) {
    if (!s || !s.url) continue;
    const url = String(s.url).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const q = getTier(s.resolution || data.resolution || 1080);
    if (!q) continue;
    const dedupeKey = url.split('?')[0] + '|' + q;
    const prev = byKey.get(dedupeKey);
    const size = fmtSize(s.size);
    if (prev) {
      if (prev.audio === 'Original' && label !== 'Original') prev.audio = label;
      if (!prev.size && size) prev.size = size;
      continue;
    }
    byKey.set(dedupeKey, {
      url,
      quality: q,
      audio: label,
      audioList: audioList.slice(),
      size,
      subtitles,
    });
  }
}

async function resolve({ id, type, season, episode, meta, deadlineMs } = {}) {
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 0;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 0;

  const ck = mt + ':' + id + ':' + se + ':' + ep;
  const hit = RC.get(ck);
  const hitTtl = hit && hit.res && hit.res.streams && hit.res.streams.length
    ? (hit.res._partial ? 8000 : 120000)
    : 15000;
  if (hit && Date.now() - hit.at < hitTtl) return hit.res;

  const t0 = Date.now();
  const hardDeadline = deadlineMs || (t0 + 8400);
  const [info, liveBase] = await Promise.all([
    (meta && meta.tmdbId)
      ? Promise.resolve({ tmdbId: String(meta.tmdbId), title: cleanTitle(meta.title || ''), year: String(meta.year || '') })
      : toTmdb(id, mt),
    resolveLiveBase(),
  ]);
  if (!info.tmdbId) return { streams: [], title: info.title, year: info.year, ms: Date.now() - t0, note: 'no-tmdb' };

  const qSuffix = isTv ? `&se=${se}&ep=${ep}` : '';
  const vQuery = isTv ? `?se=${se}&ep=${ep}` : '';
  const watchUrl = `${liveBase}/watch-tmdb/${info.tmdbId}?type=${mt}${qSuffix}`;
  const baseEmbedUrl = `${liveBase}/api/embed-tmdb/${info.tmdbId}?type=${mt}${qSuffix}`;
  const variantsUrl = `${liveBase}/api/variants-tmdb/${mt}/${info.tmdbId}${vQuery}`;

  const embTmo = Math.max(1800, Math.min(4200, hardDeadline - Date.now() - 400));
  const [watchR, varR] = await Promise.allSettled([
    fetchText(watchUrl, Math.min(2200, embTmo), 1),
    fetchJson(variantsUrl, Math.min(2200, embTmo), 1),
  ]);

  let et = watchR.status === 'fulfilled' ? extractEmbedToken(watchR.value) : '';
  let embedUrl = baseEmbedUrl + (et ? `&et=${encodeURIComponent(et)}` : '');
  const remForEmb = Math.max(1500, Math.min(3600, hardDeadline - Date.now() - 350));
  let emb = await fetchJson(embedUrl, remForEmb, 1).catch(() => null);
  if ((!emb || emb.needToken) && hardDeadline - Date.now() > 1800) {
    if (emb && emb.needToken && !et) {
      const html2 = await fetchText(watchUrl, Math.min(1800, hardDeadline - Date.now() - 900), 1).catch(() => '');
      et = extractEmbedToken(html2);
      if (et) embedUrl = baseEmbedUrl + `&et=${encodeURIComponent(et)}`;
    }
    emb = await fetchJson(embedUrl, Math.max(1200, hardDeadline - Date.now() - 250), 1).catch(() => null);
  }
  const vars = varR.status === 'fulfilled' ? varR.value : null;
  if (!emb || !emb.ok || emb.noSource) {
    return {
      streams: [],
      title: cleanTitle((emb && emb.title) || info.title || ''),
      year: String((emb && emb.year) || info.year || '').slice(0, 4),
      ms: Date.now() - t0,
      note: (emb && emb.needToken) ? 'need-token' : ((emb && emb.noSource) ? 'no-source' : 'embed-fail'),
    };
  }

  // If primary embed returned only hakunaymatata (often 429 on cloud egress), try one quick proxy fetch
  // to obtain macdn.aoneroom.com mirrors if time permits.
  const hasAoneroom = Array.isArray(emb.streams) && emb.streams.some(s => s && /aoneroom\.com/i.test(String(s.url || '')));
  if (!hasAoneroom && POOL && POOL.okNodes && POOL.okNodes().length && hardDeadline - Date.now() > 2600) {
    try {
      const pxEmb = await fetchViaPool(embedUrl, Math.min(1600, hardDeadline - Date.now() - 1200), true);
      if (pxEmb && pxEmb.ok && Array.isArray(pxEmb.streams) && pxEmb.streams.some(s => s && /aoneroom\.com/i.test(String(s.url || '')))) {
        emb = pxEmb;
      }
    } catch (_) {}
  }

  const origLabel = cleanTitle((meta && meta.originalLanguage) || info.originalLanguage || '') || 'Original';
  const dubs = selectDubVariants(vars && vars.variants).filter((d) => d.label.toLowerCase() !== origLabel.toLowerCase());
  const audioList = [origLabel, ...dubs.map(d => d.label)];
  const subtitles = extractSubtitles(emb, liveBase);
  const byKey = new Map();

  collectFromEmbed(emb, origLabel, audioList, subtitles, byKey);

  let dubMisses = (!vars && !emb.noSource) ? 1 : 0;
  if (dubs.length) {
    const leftForDubs = hardDeadline - Date.now() - 250;
    if (leftForDubs >= 500) {
      const dubBudget = Math.min(2000, leftForDubs);
      let dubDone = 0;
      const dubJobs = dubs.slice(0, 12).map(({ variant, label }) => {
        const dp = variant.detailPath ? `&dubdp=${encodeURIComponent(variant.detailPath)}` : '';
        const u = `${embedUrl}&dub=${encodeURIComponent(variant.dubSubjectId)}${dp}`;
        return fetchJson(u, Math.max(550, dubBudget - 100), 1)
          .then(d => {
            dubDone++;
            collectFromEmbed(d, label, audioList, subtitles, byKey);
          })
          .catch(() => { dubMisses++; });
      });
      await Promise.race([
        Promise.allSettled(dubJobs),
        new Promise(r => setTimeout(r, dubBudget)),
      ]);
      if (dubDone + dubMisses < dubs.length) dubMisses += (dubs.length - dubDone - dubMisses);
    } else {
      dubMisses += dubs.length;
    }
  }

  const streams = [...byKey.values()].sort((a, b) => {
    const ao = /aoneroom\.com/i.test(a.url) ? 0 : 1;
    const bo = /aoneroom\.com/i.test(b.url) ? 0 : 1;
    if (ao !== bo) return ao - bo;
    const qd = (Number(b.quality) || 0) - (Number(a.quality) || 0);
    if (qd) return qd;
    if (a.audio === origLabel && b.audio !== origLabel) return -1;
    if (b.audio === origLabel && a.audio !== origLabel) return 1;
    return a.audio.localeCompare(b.audio);
  });

  const res = {
    streams,
    title: cleanTitle(emb.title || info.title || ''),
    year: String(emb.year || info.year || '').slice(0, 4),
    ms: Date.now() - t0,
    note: streams.length ? (dubMisses ? 'partial-dubs' : '') : 'empty',
    _partial: dubMisses > 0,
  };
  if (RC.size >= 200 && !RC.has(ck)) RC.delete(RC.keys().next().value);
  RC.set(ck, { at: Date.now(), res });
  return res;
}

module.exports = { resolve, toTmdb, UA, REF, BASE, extractEmbedToken };
