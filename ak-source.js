#!/usr/bin/env node
'use strict';

/* ak-source.js — Anikoto (https://anikoto.cz) provider for nexa-play4u-addon
 * Ported & upgraded from Eclipsia (providers/zyrvael.js) with live-site server
 * verification:
 *   - Recovers both distinct CDNs: HD-1 (megaplay.buzz s=tcdn -> megap.shiora.top)
 *     and HD-2 (megaplay.buzz s=bcdn -> ncdn.imgnex.top), with VidPlay (vidtube.site)
 *     and Vidstream-1/2 automatic fallbacks while deduplicating redundant embeds.
 *   - Multi-season + multi-cour resolution (AoT S4 Part 1/2/3, Demon Slayer arcs,
 *     Solo Leveling S2 standalone search, Dragon Ball Z continuous absEp).
 *   - Real HLS master playlist resolution detection + clean ISO-639-2 subtitles.
 */

const crypto = require('crypto');
const POOL = (() => { try { return require('./p4u-pool'); } catch (_) { return null; } })();

const BASE_URL = (process.env.AK_BASE || 'https://anikoto.cz').replace(/\/+$/, '');
const TMDB_API = 'https://api.themoviedb.org/3';
const CINEMETA_API = 'https://v3-cinemeta.strem.io/meta';
const TMDB_KEY = process.env.TMDB_KEY || process.env.TMDB_API_KEY || '439c478a771f35c05022f9feabcca01c';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const BASE_HEADERS = { 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/` };
const AJAX_HEADERS = { 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/`, 'X-Requested-With': 'XMLHttpRequest' };

const AES_KEY = (() => {
  const b = Buffer.alloc(32);
  Buffer.from('i?LMTAx0Q6,:}50U', 'utf8').copy(b);
  return b;
})();
const AES_IV = (() => {
  const b = Buffer.alloc(16);
  Buffer.from("W0;27ToaUpl_P%'c", 'utf8').copy(b);
  return b;
})();

const SUB_ISO = {
  english: 'eng', arabic: 'ara', french: 'fre', francais: 'fre',
  german: 'ger', deutsch: 'ger', italian: 'ita', italiano: 'ita',
  spanish: 'spa', espanol: 'spa', portuguese: 'por', portugues: 'por',
  russian: 'rus', indonesian: 'ind', malay: 'may', thai: 'tha',
  vietnamese: 'vie', hindi: 'hin', bengali: 'ben', japanese: 'jpn',
  korean: 'kor', chinese: 'chi', turkish: 'tur', polish: 'pol',
};

const TMDB_CACHE = new Map();
const CINE_CACHE = new Map();
const SEASON_CACHE = new Map();
const SEARCH_CACHE = new Map();
const ANIME_CACHE = new Map();
const RC = new Map();

function setBounded(map, k, v, max = 300) {
  if (map.size >= max && !map.has(k)) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(k, v);
}

function cleanTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function normalizeTitle(str) {
  if (!str) return '';
  return decodeHtmlEntities(str)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function diceCoefficient(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const wordsA = na.split(' ').filter(Boolean);
  const wordsB = nb.split(' ').filter(Boolean);
  if (!wordsA.length || !wordsB.length) return 0;
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  let inter = 0;
  for (const w of setA) if (setB.has(w)) inter++;
  return (2 * inter) / (wordsA.length + wordsB.length);
}

function parseSeasonNumber(title) {
  if (!title) return null;
  const s = String(title);
  const m1 = s.match(/\b(?:season\s*(\d+)|(\d+)(?:nd|rd|th|st)\s*season)\b/i);
  if (m1) return parseInt(m1[1] || m1[2], 10);
  if (/\bfinal\s+season\b/i.test(s)) return null;
  const m2 = s.match(/\bpart\s*(\d+)\b/i);
  return m2 ? parseInt(m2[1], 10) : null;
}

function mapSubLang(label) {
  const s = String(label || '').trim().toLowerCase();
  if (/^[a-z]{3}$/.test(s)) return s;
  for (const [k, code] of Object.entries(SUB_ISO)) {
    if (s.includes(k)) return code;
  }
  return 'eng';
}

function decryptAesCbc(encryptedBase64) {
  try {
    const raw = Buffer.from(String(encryptedBase64).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const dec = crypto.createDecipheriv('aes-256-cbc', AES_KEY, AES_IV);
    const out = Buffer.concat([dec.update(raw), dec.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchText(url, headers = BASE_HEADERS, timeoutMs = 3500) {
  try {
    const r = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) return await r.text();
  } catch {}
  if (POOL && POOL.okNodes().length) {
    try {
      const pr = await POOL.pfetch(url, { ms: timeoutMs, ua: USER_AGENT, headers, noDirect: true });
      if (pr && pr.status >= 200 && pr.status < 300 && pr.body) return pr.body.toString('utf8');
    } catch {}
  }
  return null;
}

async function fetchJson(url, headers = AJAX_HEADERS, timeoutMs = 3200) {
  try {
    const r = await fetch(url, {
      headers: Object.assign({ Accept: 'application/json' }, headers),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) return await r.json();
  } catch {}
  if (POOL && POOL.okNodes().length) {
    try {
      const pr = await POOL.pfetch(url, { ms: timeoutMs, ua: USER_AGENT, headers: Object.assign({ Accept: 'application/json' }, headers), noDirect: true });
      if (pr && pr.status >= 200 && pr.status < 300 && pr.body) return JSON.parse(pr.body.toString('utf8'));
    } catch {}
  }
  return null;
}

function ymdToNum(d) {
  const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? (Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])) : 0;
}

function daysApart(n1, n2) {
  if (!n1 || !n2) return 99999;
  const toMs = (n) => Date.UTC(Math.floor(n / 10000), Math.floor((n % 10000) / 100) - 1, n % 100);
  return Math.abs(Math.round((toMs(n1) - toMs(n2)) / 86400000));
}

async function fetchCinemeta(imdbId, mt) {
  if (!imdbId) return null;
  const ck = `${mt}:${imdbId}`;
  const hit = CINE_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 3600000) return hit.val;
  const kind = mt === 'tv' ? 'series' : 'movie';
  const j = await fetchJson(`${CINEMETA_API}/${kind}/${encodeURIComponent(imdbId)}.json`, { 'User-Agent': USER_AGENT }, 2400);
  const meta = j && j.meta ? j.meta : null;
  if (!meta) return null;
  const videos = Array.isArray(meta.videos) ? meta.videos.filter((v) => v && (Number(v.season) || 0) >= 1) : [];
  videos.sort((a, b) => (Number(a.season) - Number(b.season)) || ((Number(a.episode) || Number(a.number) || 0) - (Number(b.episode) || Number(b.number) || 0)));
  const val = {
    name: cleanTitle(meta.name || ''),
    year: parseInt(String(meta.year || meta.releaseInfo || '').slice(0, 4), 10) || null,
    genres: Array.isArray(meta.genres) ? meta.genres : [],
    videos,
  };
  setBounded(CINE_CACHE, ck, { at: Date.now(), val }, 300);
  return val;
}

async function fetchTmdbSeason(tmdbId, se) {
  if (!tmdbId || se < 1) return null;
  const ck = `${tmdbId}:${se}`;
  const hit = SEASON_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 3600000) return hit.val;
  const sData = await fetchJson(`${TMDB_API}/tv/${tmdbId}/season/${se}?api_key=${TMDB_KEY}`, { 'User-Agent': USER_AGENT }, 2200);
  if (!sData || !Array.isArray(sData.episodes)) return null;
  setBounded(SEASON_CACHE, ck, { at: Date.now(), val: sData }, 300);
  return sData;
}

async function resolveTmdbDetails(id, type, season, episode, meta) {
  const raw = String(id || '').trim();
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 0;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 1;
  const ck = `${mt}:${raw}`;
  const hit = TMDB_CACHE.get(ck);
  let base = null;
  if (meta && meta.title) {
    base = {
      tmdbId: String(meta.tmdbId || ''),
      isAnimation: meta.isAnimation !== false,
      name: cleanTitle(meta.title || ''),
      originalTitle: cleanTitle(meta.originalTitle || ''),
      titles: Array.isArray(meta.names) && meta.names.length ? meta.names : [cleanTitle(meta.title || '')],
      year: meta.year || null,
      seasons: Array.isArray(meta.seasons) ? meta.seasons : [],
      cineVideos: Array.isArray(meta.cineVideos) ? meta.cineVideos : null,
      seasonData: meta.seasonData || null,
    };
  } else {
    base = (hit && Date.now() - hit.at < 3600000) ? hit.val : null;
  }

  const imdbId = (meta && meta.imdbId) || (/^tt\d+$/i.test(raw) ? raw.toLowerCase() : '');
  const cinePromise = (!base && imdbId && isTv && se > 1) ? fetchCinemeta(imdbId, mt) : null;

  if (!base) {
    let tmdbId = '';
    if (/^\d+$/.test(raw)) tmdbId = raw;
    else {
      const tm = raw.match(/^tmdb:?(\d+)$/i);
      if (tm) tmdbId = tm[1];
      else if (imdbId) {
        const f = await fetchJson(
          `${TMDB_API}/find/${encodeURIComponent(imdbId)}?api_key=${TMDB_KEY}&external_source=imdb_id`,
          { 'User-Agent': USER_AGENT },
          2500
        );
        const list = isTv
          ? [...((f && f.tv_results) || []), ...((f && f.movie_results) || [])]
          : [...((f && f.movie_results) || []), ...((f && f.tv_results) || [])];
        if (list[0] && list[0].id) tmdbId = String(list[0].id);
      }
    }

    let data = tmdbId ? await fetchJson(
      `${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=alternative_titles`,
      { 'User-Agent': USER_AGENT },
      2600
    ) : null;

    if (!data && imdbId) {
      const cine = await (cinePromise || fetchCinemeta(imdbId, mt));
      if (cine && cine.name) {
        const isAnimCine = !cine.genres.length || cine.genres.some((g) => /anim/i.test(String(g)));
        if (!isAnimCine) {
          base = { tmdbId: '', isAnimation: false, name: cine.name, originalTitle: '', titles: [cine.name], year: cine.year, seasons: [] };
        } else {
          const srch = await fetchJson(`${TMDB_API}/search/${mt}?api_key=${TMDB_KEY}&query=${encodeURIComponent(cine.name)}`, { 'User-Agent': USER_AGENT }, 2500);
          const results = (srch && Array.isArray(srch.results)) ? srch.results : [];
          const want = normalizeTitle(cine.name);
          const picked = results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16) && normalizeTitle(x.name || x.title) === want)
            || results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16))
            || results[0];
          if (picked && picked.id) {
            tmdbId = String(picked.id);
            data = await fetchJson(
              `${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=alternative_titles`,
              { 'User-Agent': USER_AGENT },
              2500
            );
          }
          if (!data) {
            base = { tmdbId: '', isAnimation: true, name: cine.name, originalTitle: '', titles: [cine.name], year: cine.year, seasons: [] };
          }
        }
      }
    }

    if (!base && !data) return null;
    if (!base && data) {
      const genres = Array.isArray(data.genres) ? data.genres : [];
      const originCountries = Array.isArray(data.origin_country) ? data.origin_country : [];
      const isAnimation = (!genres.length && originCountries.includes('JP'))
        || genres.some((g) => g && g.id === 16)
        || originCountries.includes('JP');
      const primary = cleanTitle(decodeHtmlEntities((isTv ? data.name : data.title) || ''));
      const originalTitle = cleanTitle(decodeHtmlEntities((isTv ? data.original_name : data.original_title) || ''));
      const alts = (data.alternative_titles && (data.alternative_titles.results || data.alternative_titles.titles)) || [];
      const altTitles = alts.map((e) => decodeHtmlEntities((e && e.title) || '')).filter(Boolean).slice(0, 6);
      const titles = [...new Set([primary, originalTitle, ...altTitles].filter(Boolean))];
      const date = isTv ? data.first_air_date : data.release_date;
      base = {
        tmdbId,
        isAnimation,
        name: primary || titles[0] || '',
        originalTitle,
        titles,
        year: parseInt(String(date || '').slice(0, 4), 10) || null,
        seasons: Array.isArray(data.seasons) ? data.seasons : [],
      };
    }
    setBounded(TMDB_CACHE, ck, { at: Date.now(), val: base }, 500);
  }

  if (!base.isAnimation || !isTv) return base;

  let epAirDate = '';
  let absEp = ep;
  let tmdbAbsEp = 0;
  let seasonName = '';
  let seasonYear = base.year;

  if (se > 1 || cinePromise || base.cineVideos || base.seasonData) {
    const [cine, sData] = await Promise.all([
      base.cineVideos ? Promise.resolve({ videos: base.cineVideos }) : (cinePromise || (imdbId ? fetchCinemeta(imdbId, mt) : Promise.resolve(null))),
      base.seasonData ? Promise.resolve(base.seasonData) : (base.tmdbId ? fetchTmdbSeason(base.tmdbId, se) : Promise.resolve(null)),
    ]);
    let cineAirNum = 0;
    if (cine && cine.videos && cine.videos.length) {
      const idx = cine.videos.findIndex((v) => Number(v.season) === se && (Number(v.episode) || Number(v.number)) === ep);
      if (idx >= 0) {
        absEp = idx + 1;
        epAirDate = String(cine.videos[idx].released || '').slice(0, 10);
        cineAirNum = ymdToNum(epAirDate);
      }
    }
    if (sData && Array.isArray(sData.episodes) && sData.episodes.length) {
      const firstNum = Number(sData.episodes[0].episode_number) || 1;
      const tmdbEp = sData.episodes.find((x) => Number(x.episode_number) === ep) || sData.episodes[ep - 1];
      const tmdbAirNum = tmdbEp && tmdbEp.air_date ? ymdToNum(String(tmdbEp.air_date).slice(0, 10)) : 0;
      const tmdbAligned = !cineAirNum || !tmdbAirNum || daysApart(cineAirNum, tmdbAirNum) <= 60;
      if (tmdbEp && tmdbAligned) {
        if (firstNum > 1) tmdbAbsEp = Number(tmdbEp.episode_number) || 0;
        if (!epAirDate && tmdbEp.air_date) epAirDate = String(tmdbEp.air_date).slice(0, 10);
      }
      if (sData.name) seasonName = cleanTitle(decodeHtmlEntities(sData.name));
      if (sData.air_date && tmdbAligned) {
        const sy = parseInt(String(sData.air_date).slice(0, 4), 10);
        if (sy) seasonYear = sy;
      }
    }
    if (!tmdbAbsEp && se > 1 && base.seasons && base.seasons.length && !cineAirNum) {
      let sum = 0;
      for (const s of base.seasons) {
        if (s && s.season_number > 0 && s.season_number < se) sum += Number(s.episode_count) || 0;
        if (s && s.season_number === se && !seasonName && s.name) seasonName = cleanTitle(decodeHtmlEntities(s.name));
      }
      if (sum > 0) tmdbAbsEp = sum + ep;
    }
  }
  const epAirNum = ymdToNum(epAirDate);
  if (epAirNum) seasonYear = Math.floor(epAirNum / 10000);

  return Object.assign({}, base, {
    year: seasonYear || base.year,
    baseYear: base.year,
    seasonName,
    epAirDate,
    epAirNum,
    absEp: tmdbAbsEp || absEp,
  });
}

async function searchAnikoto(query) {
  const q = cleanTitle(query);
  if (!q) return [];
  const ck = q.toLowerCase();
  const hit = SEARCH_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 900000) return hit.val;

  const term = encodeURIComponent(q);
  const html = await fetchText(`${BASE_URL}/filter?keyword=${term}`, BASE_HEADERS, 3200);
  let out = [];
  if (html) {
    const re = /<div class="item [\s\S]*?<div class="ani poster tip" data-tip="(\d+)"[\s\S]*?<a class="name d-title" href="([^"]+)"(?:\s+data-jp="([^"]*)")?[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      out.push({
        id: m[1],
        url: m[2],
        jpTitle: m[3] ? decodeHtmlEntities(m[3].trim()) : '',
        title: decodeHtmlEntities(m[4].replace(/<[^>]+>/g, '').trim()),
      });
    }
  }
  if (!out.length) {
    const json = await fetchJson(`${BASE_URL}/ajax/anime/search?keyword=${term}`, AJAX_HEADERS, 2800);
    const result = (json && json.result && json.result.html) || '';
    const re2 = /<a class="item" href="([^"]+)"[\s\S]*?<div class="name d-title"[^>]*>([\s\S]*?)<\/div>/gi;
    let m;
    while ((m = re2.exec(result)) !== null) {
      out.push({
        id: '',
        url: m[1],
        jpTitle: '',
        title: decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '').trim()),
      });
    }
  }
  setBounded(SEARCH_CACHE, ck, { at: Date.now(), val: out }, 300);
  return out;
}

function buildSearchQueries(details, isTv, season) {
  const title = details.name || '';
  const orig = details.originalTitle || '';
  const list = [];
  if (isTv && season > 1) {
    list.push(`${title} Season ${season}`);
    const ord = { 2: '2nd', 3: '3rd', 4: '4th', 5: '5th', 6: '6th' }[season];
    if (ord) list.push(`${title} ${ord} Season`);
    if (details.seasonName && !/^season\s*\d+$/i.test(details.seasonName)) {
      list.push(`${title} ${details.seasonName}`);
    }
  }
  list.push(title);
  if (orig && orig !== title) list.push(orig);
  if (title.includes(':')) list.push(title.split(':')[0].trim());
  if (title.includes('-')) list.push(title.split('-')[0].trim());
  for (const a of (details.titles || [])) list.push(a);
  return [...new Set(list.map(cleanTitle).filter((x) => x.length >= 2))].slice(0, 4);
}

function stripSeasonSuffix(s) {
  return String(s || '')
    .replace(/\b(?:season\s*\d+|\d+(?:st|nd|rd|th)\s*season|part\s*\d+|final\s+season)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreTitleMatch(candidateTitle, candidateJp, targetTitle, targetSeason) {
  const cn = normalizeTitle(candidateTitle);
  const jn = candidateJp ? normalizeTitle(candidateJp) : '';
  const tn = normalizeTitle(targetTitle);
  const cBase = normalizeTitle(stripSeasonSuffix(candidateTitle));
  const jBase = candidateJp ? normalizeTitle(stripSeasonSuffix(candidateJp)) : '';
  const tBase = normalizeTitle(stripSeasonSuffix(targetTitle)) || tn;
  if ((!cn && !jn) || !tn) return 0;

  let baseBest = 0;
  for (const [cand, cndB] of [[cn, cBase || cn], [jn, jBase || jn]]) {
    if (!cand) continue;
    const cns = cand.replace(/\s+/g, '');
    const tns = tn.replace(/\s+/g, '');
    const cbns = cndB.replace(/\s+/g, '');
    const tbns = tBase.replace(/\s+/g, '');
    if (cand === tn || (cns.length >= 4 && cns === tns)) { baseBest = 1; break; }
    if (cndB === tBase || (cbns.length >= 4 && cbns === tbns)) { baseBest = Math.max(baseBest, 0.94); continue; }
    const ratio = Math.min(cndB.length, tBase.length) / Math.max(cndB.length, tBase.length);
    if (cndB.startsWith(tBase + ' ') || tBase.startsWith(cndB + ' ')) baseBest = Math.max(baseBest, Math.max(0.78, 0.9 * ratio));
    else if (cndB.startsWith(tBase) || tBase.startsWith(cndB)) baseBest = Math.max(baseBest, 0.85 * ratio);
    else if (cndB.includes(tBase) || tBase.includes(cndB)) baseBest = Math.max(baseBest, 0.68 * ratio);
    else baseBest = Math.max(baseBest, diceCoefficient(cndB, tBase));
  }

  // Never let season numbers boost an unrelated anime title
  if (baseBest < 0.45) return baseBest * 0.5;

  let best = baseBest;
  if (targetSeason && targetSeason > 1) {
    const cs = parseSeasonNumber(candidateTitle) || (candidateJp ? parseSeasonNumber(candidateJp) : null);
    if (cs === targetSeason) best += 0.55;
    else if (cs !== null) best -= 0.4;
    else best -= 0.15;
  } else if (targetSeason === 1) {
    const cs = parseSeasonNumber(candidateTitle) || (candidateJp ? parseSeasonNumber(candidateJp) : null);
    if (cs !== null && cs > 1) best -= 0.35;
  }
  return Math.max(0, best);
}

function pickBestCandidate(candidates, details, isTv, season) {
  if (!candidates || !candidates.length) return null;
  const targets = [
    details.name,
    details.originalTitle,
    ...(isTv && season > 1 ? [`${details.name} Season ${season}`] : []),
    ...(isTv && season > 1 && details.seasonName && !/^season\s*\d+$/i.test(details.seasonName) ? [`${details.name} ${details.seasonName}`] : []),
    ...(details.titles || []),
  ].filter(Boolean);

  const isMovie = !isTv;
  let best = null;
  let high = -1;
  for (const cand of candidates) {
    let score = 0;
    for (const t of targets) {
      const s = scoreTitleMatch(cand.title, cand.jpTitle, t, isTv ? season : 0);
      if (s > score) score = s;
    }
    const isItemMovie = /\bmovie\b/i.test(cand.title) || /\/movie\b/i.test(cand.url);
    const isItemSpecial = /\b(?:ova|ona|specials?|recap|summary|sibling'?s bond)\b/i.test(cand.title);
    if (isMovie && !isItemMovie) score *= 0.65;
    else if (!isMovie && isItemMovie) score *= 0.55;
    else if (!isMovie && isItemSpecial && !/\b(?:ova|special|recap)\b/i.test(details.name || '')) score *= 0.55;
    if (score > high) {
      high = score;
      best = cand;
    }
  }
  return high >= 0.3 ? best : null;
}

async function resolveAnimeIdFromUrl(pageUrl) {
  const html = await fetchText(pageUrl, BASE_HEADERS, 2800);
  const m = html && html.match(/data-id="(\d+)"/);
  return m ? m[1] : null;
}

async function fetchAnimeSeasons(animeId) {
  const ck = `s:${animeId}`;
  const hit = ANIME_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 1800000) return hit.val;

  const json = await fetchJson(`${BASE_URL}/api/seasons/${encodeURIComponent(animeId)}`, AJAX_HEADERS, 2600);
  const html = (json && json.result) || '';
  const out = [];
  const re = /<div class="swiper-slide season (active)?">[\s\S]*?<a href="([^"]+)"[^>]*>[\s\S]*?<div class="name"[^>]*>([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({ active: !!m[1], url: m[2], name: decodeHtmlEntities(m[3].trim()) });
  }
  setBounded(ANIME_CACHE, ck, { at: Date.now(), val: out }, 300);
  return out;
}

async function fetchEpisodeList(animeId) {
  const ck = `e:${animeId}`;
  const hit = ANIME_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 900000) return hit.val;

  const json = await fetchJson(`${BASE_URL}/ajax/episode/list/${encodeURIComponent(animeId)}`, AJAX_HEADERS, 2800);
  const html = (json && json.result) || '';
  const out = [];
  const re = /<a[^>]+data-id="(\d+)"[^>]+data-num="([^"]+)"[^>]+data-ids="([^"]+)"(?:[^>]*data-mal="(\d+)")?[^>]*>(?:<b>([^<]*)<\/b>)?(?:\s*<span[^>]*class="d-title"[^>]*>([^<]*)<\/span>)?/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const num = parseFloat(m[2]);
    out.push({
      id: m[1],
      num: Number.isFinite(num) ? num : out.length + 1,
      dataIds: m[3],
      title: m[6] ? decodeHtmlEntities(m[6].trim()) : '',
    });
  }
  setBounded(ANIME_CACHE, ck, { at: Date.now(), val: out }, 300);
  return out;
}

async function resolveSeasonEpisodes(baseAnimeId, matchedTitle, isTv, season, episode, details) {
  if (!isTv || season <= 1) {
    const episodes = await fetchEpisodeList(baseAnimeId);
    // Cinemeta often puts Season 2+ under Season 1 continuous numbering (e.g. Solo Leveling S1E13 -> Season 2 Ep 1)
    if (isTv && episode > episodes.length && episodes.length > 0) {
      const seasons = await fetchAnimeSeasons(baseAnimeId);
      if (seasons.length > 1) {
        const ids = await Promise.all(seasons.map((s) => (s.active ? Promise.resolve(baseAnimeId) : resolveAnimeIdFromUrl(s.url))));
        const epLists = await Promise.all(ids.map((id) => (id ? fetchEpisodeList(id) : Promise.resolve([]))));
        let offset = 0;
        for (const list of epLists) {
          if (!list.length) continue;
          if (episode <= offset + list.length) {
            const localEp = episode - offset;
            const found = list.find((e) => e.num === localEp) || list[localEp - 1];
            if (found) return { episodes: [found], forcedEpisode: found, matchedDirectly: true };
          }
          offset += list.length;
        }
      }
    }
    return { episodes, matchedDirectly: true };
  }

  // If the search hit itself already includes Season N (e.g. Solo Leveling Season 2), use it directly
  if (parseSeasonNumber(matchedTitle) === season) {
    const episodes = await fetchEpisodeList(baseAnimeId);
    return { episodes, matchedDirectly: true };
  }

  const seasons = await fetchAnimeSeasons(baseAnimeId);
  if (seasons.length) {
    let picked = [];
    if (details.seasonName && !/^(?:season\s*\d+|specials?)$/i.test(details.seasonName.trim())) {
      const cleanArc = (s) => normalizeTitle(String(s || '').replace(/\b(?:arc|tv\s*ver\.?|season\s*\d+)\b/gi, ' '));
      const want = cleanArc(details.seasonName);
      if (want.length >= 3) {
        picked = seasons.filter((s) => {
          if (/\b(?:the\s+movie|movie)\b/i.test(s.name) && !/\bmovie\b/i.test(details.seasonName)) return false;
          const sn = cleanArc(s.name);
          return sn && (sn.includes(want) || want.includes(sn));
        });
      }
    }
    if (!picked.length) {
      picked = seasons.filter((s) => parseSeasonNumber(s.name) === season);
    }

    if (picked.length === 1) {
      const targetId = picked[0].active ? baseAnimeId : await resolveAnimeIdFromUrl(picked[0].url);
      const episodes = await fetchEpisodeList(targetId || baseAnimeId);
      return { episodes, matchedDirectly: true };
    }

    if (picked.length > 1) {
      // Multi-cour season (e.g. Attack on Titan Season 4 Part 1, Part 2, Part 3)
      const ids = await Promise.all(picked.map((s) => (s.active ? Promise.resolve(baseAnimeId) : resolveAnimeIdFromUrl(s.url))));
      const epLists = await Promise.all(ids.map((id) => (id ? fetchEpisodeList(id) : Promise.resolve([]))));
      let offset = 0;
      for (const list of epLists) {
        if (!list.length) continue;
        if (episode <= offset + list.length) {
          const localEp = episode - offset;
          const found = list.find((e) => e.num === localEp) || list[localEp - 1];
          if (found) return { episodes: [found], forcedEpisode: found, matchedDirectly: true };
        }
        offset += list.length;
      }
      // Also check direct episode number match across parts (if numbered continuously like 76..87)
      for (const list of epLists) {
        const found = list.find((e) => e.num === episode) || (details.absEp ? list.find((e) => e.num === details.absEp) : null);
        if (found) return { episodes: [found], forcedEpisode: found, matchedDirectly: true };
      }
      return { episodes: epLists[0] || [], matchedDirectly: true };
    }
  }

  const episodes = await fetchEpisodeList(baseAnimeId);
  return { episodes, matchedDirectly: false };
}

function selectTargetEpisode(episodes, episode, details, matchedDirectly) {
  if (!episodes || !episodes.length) return null;
  const target = Math.max(1, Number(episode) || 1);
  // Long-running single-entry anime (e.g. Dragon Ball Z 291 eps) with Season > 1
  if (!matchedDirectly && episodes.length > 40 && details.absEp > target) {
    const byAbs = episodes.find((e) => e.num === details.absEp) || episodes[details.absEp - 1];
    if (byAbs) return byAbs;
  }
  const exact = episodes.find((e) => e.num === target);
  if (exact) return exact;
  if (details.absEp > 0) {
    const byAbs = episodes.find((e) => e.num === details.absEp);
    if (byAbs) return byAbs;
  }
  return target <= episodes.length ? (episodes[target - 1] || null) : null;
}

async function fetchServerList(dataIds) {
  const json = await fetchJson(`${BASE_URL}/ajax/server/list?servers=${encodeURIComponent(dataIds)}`, AJAX_HEADERS, 2600);
  const html = (json && json.result) || '';
  const blocks = [];
  const blockRe = /<div class="type" data-type="(sub|dub)">([\s\S]*?)<\/div>/gi;
  let bm;
  while ((bm = blockRe.exec(html)) !== null) {
    const itemRe = /<li[^>]*data-link-id="([^"]+)"[^>]*>([\s\S]*?)<\/li>/gi;
    let im;
    while ((im = itemRe.exec(bm[2])) !== null) {
      blocks.push({
        type: bm[1].toLowerCase(),
        linkId: im[1],
        serverName: decodeHtmlEntities(im[2].replace(/<[^>]+>/g, '').trim()),
      });
    }
  }
  return blocks;
}

function parseMasterQuality(txt) {
  let maxH = 0;
  const rx = /#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)/gi;
  let m;
  while ((m = rx.exec(txt || '')) !== null) {
    const h = Number(m[1]) || 0;
    if (h > maxH) maxH = h;
  }
  if (maxH >= 2000) return '2160';
  if (maxH >= 1300) return '1440';
  if (maxH >= 1000) return '1080';
  if (maxH >= 700) return '720';
  if (maxH >= 450) return '480';
  if (maxH >= 320) return '360';
  return '';
}

function buildSubtitles(rawTracks, headers) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (rawTracks || []).length; i++) {
    const t = rawTracks[i];
    if (!t || t.kind === 'thumbnails') continue;
    const url = String(t.file || t.url || '').trim();
    if (!/^https?:\/\//i.test(url) || /thumbnails\.vtt/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const label = String(t.label || 'English').trim();
    const lang3 = mapSubLang(label);
    out.push({
      id: `ak-${lang3}-${i}`,
      lang: lang3,
      url,
      ...(headers ? { headers } : {}),
    });
  }
  return out;
}

async function fetchPlayerUrl(linkId) {
  const json = await fetchJson(`${BASE_URL}/ajax/server?get=${encodeURIComponent(linkId)}`, AJAX_HEADERS, 2400);
  return (json && json.result && json.result.url) || null;
}

async function extractFromPlayerUrl(playerUrl, server) {
  if (!playerUrl || !/^https?:\/\//i.test(playerUrl)) return null;
  let parsed;
  try { parsed = new URL(playerUrl); } catch { return null; }

  const playerHtml = await fetchText(playerUrl, BASE_HEADERS, 2600);
  if (!playerHtml) return null;
  const didM = playerHtml.match(/data-id="(\d+)"/);
  if (!didM) return null;

  const playerOrigin = parsed.origin;
  const sParam = parsed.searchParams.get('s') || 'tcdn';
  const sourcesUrl = `${playerOrigin}/stream/getSourcesNew?id=${didM[1]}&s=${encodeURIComponent(sParam)}`;
  const sourcesJson = await fetchJson(sourcesUrl, {
    'User-Agent': USER_AGENT,
    Referer: playerUrl,
    'X-Requested-With': 'XMLHttpRequest',
  }, 2600);
  if (!sourcesJson) return null;

  let masterUrl = sourcesJson.sources && sourcesJson.sources.file;
  if (!masterUrl && sourcesJson.enc) {
    const dec = decryptAesCbc(sourcesJson.enc);
    masterUrl = dec && dec.file;
  }
  if (!masterUrl || typeof masterUrl !== 'string' || !/^https?:\/\//i.test(masterUrl)) return null;
  if (/tiktokcdn\.com/i.test(masterUrl)) return null;
  if (masterUrl.includes('fetch.nexabloom.top')) {
    masterUrl = masterUrl.replace('fetch.nexabloom.top', 'ncdn.imgnex.top');
  }

  const streamHeaders = {
    'User-Agent': USER_AGENT,
    Referer: `${playerOrigin}/`,
    Origin: playerOrigin,
  };

  let quality = '1080';
  const masterTxt = await fetchText(masterUrl, streamHeaders, 2200);
  if (!masterTxt || !masterTxt.includes('#EXTM3U')) return null;
  const q = parseMasterQuality(masterTxt);
  if (q) quality = q;

  const audio = server.type === 'dub' ? 'English' : 'Japanese';
  return {
    url: masterUrl,
    quality,
    audio,
    audioList: [audio],
    server: server.serverName,
    note: '',
    type: 'hls',
    headers: streamHeaders,
    subtitles: buildSubtitles(sourcesJson.tracks || [], streamHeaders),
  };
}

async function resolveLanguageServers(servers, deadlineMs) {
  if (!servers.length) return [];
  const rank = (name) => {
    const n = String(name || '').toLowerCase();
    if (n === 'vidstream-1') return 0;
    if (n === 'vidstream-2') return 1;
    if (n === 'hd-1') return 2;
    if (n === 'hd-2') return 3;
    if (n === 'vidplay') return 9;
    return 5;
  };
  const ordered = servers.slice().sort((a, b) => rank(a.serverName) - rank(b.serverName));

  // Primary pass: Vidstream-1 + HD-1 + HD-2 in parallel (skipping broken VidPlay tiktokcdn 404)
  const primary = ordered.filter((s) => /^(?:vidstream-1|hd-[12])$/i.test(s.serverName));
  const backups = ordered.filter((s) => !/^(?:vidstream-1|hd-[12]|vidplay)$/i.test(s.serverName));
  const initialBatch = primary.length ? primary : ordered.filter((s) => !/^vidplay$/i.test(s.serverName)).slice(0, 3);

  const playerEntries = await Promise.all(initialBatch.map(async (s) => ({
    server: s,
    playerUrl: await fetchPlayerUrl(s.linkId),
  })));

  const seenPlayerKey = new Set();
  const uniqueTasks = [];
  for (const item of playerEntries) {
    if (!item.playerUrl) continue;
    let pk = item.playerUrl;
    try {
      const u = new URL(item.playerUrl);
      pk = `${u.origin}${u.pathname}|${u.searchParams.get('s') || 'tcdn'}`;
    } catch {}
    if (seenPlayerKey.has(pk)) continue;
    seenPlayerKey.add(pk);
    uniqueTasks.push(extractFromPlayerUrl(item.playerUrl, item.server));
  }

  let results = (await Promise.all(uniqueTasks)).filter(Boolean);

  // Fallback pass: if primary yielded nothing, try remaining non-VidPlay backups (e.g. Vidstream-2)
  if (!results.length && backups.length && Date.now() < deadlineMs - 1000) {
    for (const s of backups.slice(0, 3)) {
      const pUrl = await fetchPlayerUrl(s.linkId);
      if (!pUrl) continue;
      const st = await extractFromPlayerUrl(pUrl, s);
      if (st) {
        results.push(st);
        break;
      }
    }
  }

  return results;
}

async function resolve({ id, type, season, episode, meta, deadlineMs: argDeadline } = {}) {
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 0;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 1;

  const ck = `${mt}:${id}:${se}:${ep}`;
  const hit = RC.get(ck);
  if (hit && Date.now() - hit.at < (hit.res && hit.res.streams && hit.res.streams.length ? 180000 : 25000)) {
    return hit.res;
  }

  const t0 = Date.now();
  const deadlineMs = argDeadline || (t0 + 9600);
  const details = await resolveTmdbDetails(id, mt, se, ep, meta);
  if (!details || !details.titles.length) {
    return { streams: [], title: (details && details.name) || '', year: '', ms: Date.now() - t0, note: 'no-tmdb' };
  }
  if (!details.isAnimation) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'not-anime' };
  }

  const queries = buildSearchQueries(details, isTv, se);
  const searchLists = await Promise.all(queries.map(searchAnikoto));
  const merged = [];
  const seenCand = new Set();
  for (const list of searchLists) {
    for (const item of list) {
      const key = item.id || item.url;
      if (!key || seenCand.has(key)) continue;
      seenCand.add(key);
      merged.push(item);
    }
  }
  if (!merged.length) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-search' };
  }

  const matched = pickBestCandidate(merged, details, isTv, se);
  if (!matched) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-match' };
  }

  const animeId = matched.id || await resolveAnimeIdFromUrl(matched.url);
  if (!animeId) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-id' };
  }

  const { episodes, forcedEpisode, matchedDirectly } = await resolveSeasonEpisodes(animeId, matched.title, isTv, se, ep, details);
  const targetEp = forcedEpisode || selectTargetEpisode(episodes, ep, details, matchedDirectly);
  if (!targetEp || !targetEp.dataIds) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-ep' };
  }

  const allServers = await fetchServerList(targetEp.dataIds);
  if (!allServers.length) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-servers' };
  }

  const subServers = allServers.filter((s) => s.type === 'sub');
  const dubServers = allServers.filter((s) => s.type === 'dub');

  const rawStreams = [];
  await Promise.race([
    Promise.all([
      resolveLanguageServers(subServers, deadlineMs).then((arr) => { if (Array.isArray(arr)) rawStreams.push(...arr); }).catch(() => {}),
      resolveLanguageServers(dubServers, deadlineMs).then((arr) => { if (Array.isArray(arr)) rawStreams.push(...arr); }).catch(() => {}),
    ]),
    new Promise((r) => setTimeout(r, Math.max(1200, deadlineMs - Date.now()))),
  ]);
  const seenUrls = new Set();
  const streams = [];
  for (const s of rawStreams) {
    if (!s || !s.url || seenUrls.has(s.url)) continue;
    seenUrls.add(s.url);
    streams.push(s);
  }

  const orderServer = { 'Vidstream-1': 0, 'Vidstream-2': 1, 'HD-1': 2, 'HD-2': 3, VidPlay: 9 };
  streams.sort((a, b) => {
    const qd = (Number(b.quality) || 0) - (Number(a.quality) || 0);
    if (qd) return qd;
    return (orderServer[a.server] ?? 9) - (orderServer[b.server] ?? 9);
  });

  const result = {
    streams,
    title: details.name || cleanTitle(matched.title || ''),
    year: String(details.year || ''),
    epTitle: (targetEp.title && !/^Episode \d+$/i.test(targetEp.title)) ? targetEp.title : '',
    ms: Date.now() - t0,
    note: streams.length ? '' : 'empty',
  };
  setBounded(RC, ck, { at: Date.now(), res: result }, 200);
  return result;
}

module.exports = {
  resolve,
  USER_AGENT,
  BASE_URL,
  decryptAesCbc,
  parseMasterQuality,
  normalizeTitle,
  parseSeasonNumber,
  scoreTitleMatch,
  buildSubtitles,
};
