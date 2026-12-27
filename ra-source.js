#!/usr/bin/env node
'use strict';

/* ra-source.js — Re:ANIME (https://reanime.cz, moved from reanime.to) provider for nexa-play4u-addon
 * Direct upstream implementation recovering ALL servers (including HD-2 which Eclipsia dropped)
 * plus HTTP master/variant playlist rewriting (fixing relative key.bin + replacing broken data: URIs)
 * and direct MKV streams with exact file sizes and subtitles.
 */

const crypto = require('node:crypto');
const BASE_URL = (process.env.RA_BASE || 'https://reanime.cz').replace(/\/+$/, '');
const POOL = (() => { try { return require('./p4u-pool'); } catch (_) { return null; } })();
const FLIX_BASE = 'https://flixcloud.cc';
const ENC_DEC_API = 'https://enc-dec.app/api';
const CINEMETA_API = 'https://v3-cinemeta.strem.io/meta';
const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_KEY = process.env.TMDB_KEY || '439c478a771f35c05022f9feabcca01c';
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const FLIX_HEADERS = { 'User-Agent': USER_AGENT, Referer: `${FLIX_BASE}/`, Origin: FLIX_BASE };

const TMDB_CACHE = new Map();
const CINE_CACHE = new Map();
const SEASON_CACHE = new Map();
const SHOW_CACHE = new Map();
const RC = new Map();

const SUB_ISO = {
  english: 'eng', arabic: 'ara', french: 'fre', german: 'ger', italian: 'ita',
  spanish: 'spa', portuguese: 'por', russian: 'rus', indonesian: 'ind',
  malay: 'may', thai: 'tha', vietnamese: 'vie', hindi: 'hin', bengali: 'ben',
  japanese: 'jpn', korean: 'kor', chinese: 'chi', turkish: 'tur',
};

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

function mapSubLang(label) {
  const s = String(label || '').trim().toLowerCase();
  if (/^[a-z]{3}$/.test(s)) return s;
  for (const [k, code] of Object.entries(SUB_ISO)) {
    if (s.includes(k)) return code;
  }
  return 'eng';
}

function fmtSize(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return '';
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  return Math.max(1, Math.round(b / 1048576)) + ' MB';
}

function parseJsObjectLiteral(source) {
  let json = '';
  let cursor = 0;

  while (cursor < source.length) {
    const char = source[cursor];
    if (char === '"' || char === "'") {
      let end = cursor + 1;
      let body = '';
      while (end < source.length && source[end] !== char) {
        if (source[end] === '\\') { body += source[end] + (source[end + 1] || ''); end += 2; }
        else { body += source[end]; end += 1; }
      }
      json += char === '"' ? `"${body}"` : JSON.stringify(body.replace(/\\'/g, "'"));
      cursor = end + 1;
    } else if (/[A-Za-z_$]/.test(char)) {
      let end = cursor;
      while (end < source.length && /[\w$]/.test(source[end])) end += 1;
      const word = source.slice(cursor, end);

      let lookahead = end;
      while (lookahead < source.length && /\s/.test(source[lookahead])) lookahead += 1;

      if (source[lookahead] === ':') {
        json += JSON.stringify(word);
      } else if (word === 'void') {
        if (source[lookahead] === '0') lookahead += 1;
        json += 'null';
        end = lookahead;
      } else if (word === 'true' || word === 'false' || word === 'null') {
        json += word;
      } else {
        json += 'null';
      }
      cursor = end;
    } else if (char === '!' && (source[cursor + 1] === '0' || source[cursor + 1] === '1')) {
      json += source[cursor + 1] === '0' ? 'true' : 'false';
      cursor += 2;
    } else {
      json += char;
      cursor += 1;
    }
  }

  return JSON.parse(json.replace(/,(\s*[}\]])/g, '$1'));
}

async function reqText(url, headers = {}, timeoutMs = 3000) {
  try {
    const r = await fetch(url, {
      headers: Object.assign({ 'User-Agent': USER_AGENT }, headers),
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

async function reqJson(url, headers = {}, timeoutMs = 3000) {
  try {
    const r = await fetch(url, {
      headers: Object.assign({ 'User-Agent': USER_AGENT, Accept: 'application/json' }, headers),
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

async function callEncDec(path, body, timeoutMs = 2800) {
  try {
    const r = await fetch(ENC_DEC_API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const payload = await r.json();
    return payload && payload.status === 200 && payload.result ? payload.result : null;
  } catch {
    return null;
  }
}

function ymdToNum(d) {
  if (!d) return 0;
  if (typeof d === 'object') {
    const y = Number(d.year) || 0, m = Number(d.month) || 1, day = Number(d.day) || 1;
    return y ? (y * 10000 + m * 100 + day) : 0;
  }
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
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
  const j = await reqJson(`${CINEMETA_API}/${kind}/${encodeURIComponent(imdbId)}.json`, {}, 2400);
  const meta = j && j.meta ? j.meta : null;
  if (!meta) return null;
  const videos = Array.isArray(meta.videos) ? meta.videos.filter((v) => v && (Number(v.season) || 0) >= 1) : [];
  videos.sort((a, b) => (Number(a.season) - Number(b.season)) || ((Number(a.episode) || Number(a.number) || 0) - (Number(b.episode) || Number(b.number) || 0)));
  const val = {
    name: cleanTitle(meta.name || ''),
    year: String(meta.year || meta.releaseInfo || '').slice(0, 4),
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
  const sData = await reqJson(`${TMDB_API}/tv/${tmdbId}/season/${se}?api_key=${TMDB_KEY}`, {}, 2400);
  if (!sData || !Array.isArray(sData.episodes)) return null;
  setBounded(SEASON_CACHE, ck, { at: Date.now(), val: sData }, 300);
  return sData;
}

async function toTmdbInfo(id, type, season, episode, meta) {
  const raw = String(id || '').trim();
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 1;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 1;
  const ck = `${mt}:${raw}`;
  const hit = TMDB_CACHE.get(ck);
  let base = null;
  if (meta && meta.title) {
    base = {
      tmdbId: String(meta.tmdbId || ''),
      imdbId: meta.imdbId || '',
      isAnimation: meta.isAnimation !== false,
      title: cleanTitle(meta.title || ''),
      year: String(meta.year || ''),
      titles: Array.isArray(meta.names) && meta.names.length ? meta.names : [cleanTitle(meta.title || '')],
      seasons: Array.isArray(meta.seasons) ? meta.seasons : [],
      cineVideos: Array.isArray(meta.cineVideos) ? meta.cineVideos : null,
      seasonData: meta.seasonData || null,
    };
  } else {
    base = (hit && Date.now() - hit.at < 3600000) ? hit.val : null;
  }

  let imdbId = (meta && meta.imdbId) || (/^tt\d+$/i.test(raw) ? raw.toLowerCase() : '');
  const cinePromise = (!base && imdbId && isTv && se > 1) ? fetchCinemeta(imdbId, mt) : null;

  if (!base) {
    let tmdbId = '';
    if (/^\d+$/.test(raw)) tmdbId = raw;
    else {
      const tm = raw.match(/^tmdb:?(\d+)$/i);
      if (tm) tmdbId = tm[1];
      else if (imdbId) {
        const f = await reqJson(`${TMDB_API}/find/${encodeURIComponent(imdbId)}?api_key=${TMDB_KEY}&external_source=imdb_id`, {}, 2500);
        const list = isTv
          ? [...((f && f.tv_results) || []), ...((f && f.movie_results) || [])]
          : [...((f && f.movie_results) || []), ...((f && f.tv_results) || [])];
        if (list[0] && list[0].id) tmdbId = String(list[0].id);
      }
    }

    let data = tmdbId ? await reqJson(`${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}`, {}, 2500) : null;

    // Fallback: if TMDB /find failed for an IMDb ID (e.g. Dragon Ball Z tt0214341), use Cinemeta + TMDB search
    if (!data && imdbId) {
      const cine = await (cinePromise || fetchCinemeta(imdbId, mt));
      if (cine && cine.name) {
        const isAnimCine = !cine.genres.length || cine.genres.some((g) => /anim/i.test(String(g)));
        if (!isAnimCine) {
          base = { tmdbId: '', imdbId, isAnimation: false, title: cine.name, year: cine.year, titles: [cine.name], seasons: [] };
        } else {
          const srch = await reqJson(`${TMDB_API}/search/${mt}?api_key=${TMDB_KEY}&query=${encodeURIComponent(cine.name)}`, {}, 2500);
          const results = (srch && Array.isArray(srch.results)) ? srch.results : [];
          const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
          const want = norm(cine.name);
          const picked = results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16) && norm(x.name || x.title) === want)
            || results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16))
            || results[0];
          if (picked && picked.id) {
            tmdbId = String(picked.id);
            data = await reqJson(`${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}`, {}, 2500);
          }
          if (!data) {
            base = { tmdbId: '', imdbId, isAnimation: true, title: cine.name, year: cine.year, titles: [cine.name], seasons: [] };
          }
        }
      }
    }

    if (!base && !data) return null;
    if (!base && data) {
      const genres = Array.isArray(data.genres) ? data.genres : [];
      const isAnimation = !genres.length || genres.some((g) => g && g.id === 16);
      const titles = [...new Set([data.name, data.title, data.original_name, data.original_title].filter(Boolean))].slice(0, 4);
      base = {
        tmdbId,
        imdbId,
        isAnimation,
        title: cleanTitle(data.name || data.title || titles[0] || ''),
        year: String(data.first_air_date || data.release_date || '').slice(0, 4),
        titles,
        seasons: Array.isArray(data.seasons) ? data.seasons : [],
      };
    }
    setBounded(TMDB_CACHE, ck, { at: Date.now(), val: base }, 500);
  }

  if (!base.isAnimation || !isTv) return base;

  let epAirDate = '';
  let absEp = ep;
  let tmdbAbsEp = 0;
  let seasonEpCount = 0;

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
      seasonEpCount = cine.videos.filter((v) => Number(v.season) === se).length;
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
      if (!seasonEpCount && tmdbAligned) seasonEpCount = sData.episodes.length;
    }
    if (!tmdbAbsEp && se > 1 && base.seasons && base.seasons.length && !cineAirNum) {
      let sum = 0;
      for (const s of base.seasons) {
        if (s && s.season_number > 0 && s.season_number < se) sum += Number(s.episode_count) || 0;
      }
      if (sum > 0) tmdbAbsEp = sum + ep;
    }
  }

  return Object.assign({}, base, {
    epAirDate,
    epAirNum: ymdToNum(epAirDate),
    absEp: tmdbAbsEp || absEp,
    seasonEpCount,
  });
}

async function fetchServerList(path) {
  const res = await reqJson(`${BASE_URL}${path}`, { Accept: 'application/json', Referer: `${BASE_URL}/watch/` }, 2800);
  return res && res.success === true && Array.isArray(res.servers) ? res.servers : [];
}

function rankSearchSlugs(items, info, mt, season) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const baseNorm = norm(info.title);
  const baseFlat = baseNorm.replace(/\s+/g, '');
  const scored = [];
  const seen = new Set();
  for (const it of items) {
    if (!it || !it.anime_id || seen.has(it.anime_id)) continue;
    seen.add(it.anime_id);
    const t = it.title || {};
    const names = [t.english, t.romaji, t.user_preferred].filter(Boolean).join(' ');
    const n = norm(names);
    const nf = n.replace(/\s+/g, '');
    let score = 0;
    if (n === baseNorm || (baseFlat.length >= 4 && nf.includes(baseFlat))) score += 80;
    else if (n.startsWith(baseNorm)) score += 50;
    else if (baseNorm && n.includes(baseNorm)) score += 30;
    if (mt === 'tv' && season > 1) {
      if (new RegExp(`season\\s*0*${season}\\b|\\b0*${season}(?:nd|rd|th)\\s*season\\b`).test(n)) score += 60;
      if (/\b(part|arc|cour|final|separation|conflict|calamity|entertainment|swordsmith|hashira|mugen)\b/.test(n)) score += 25;
      if (/\b(movie|film|recap|ova|specials?)\b/.test(n) && !baseNorm.includes('movie')) score -= 20;
    } else if (mt === 'movie') {
      if (/\b(movie|film)\b/.test(n)) score += 20;
    }
    scored.push({ slug: it.anime_id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 12).map((x) => x.slug);
}

function pickAnimeAndEpisode(candidates, info, mt, season, episode) {
  const targetId = info.tmdbId ? parseInt(info.tmdbId, 10) : 0;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const titleNorms = new Set(info.titles.map(norm).filter(Boolean));
  const epDateNum = info.epAirNum || 0;

  const isMovieFmt = (c) => String(c.format || '').toUpperCase() === 'MOVIE';
  const formatOk = (c) => (mt === 'tv' ? !isMovieFmt(c) : true);
  const idMatch = (c) => (
    (targetId && parseInt(c.themoviedb_id, 10) === targetId)
    || (info.imdbId && String(c.imdb_id || '').toLowerCase() === info.imdbId)
  );
  const titleMatch = (c) => {
    const t = c.title || {};
    const list = [t.english, t.romaji, t.user_preferred, ...(Array.isArray(c.synonyms) ? c.synonyms : [])];
    return list.some((x) => titleNorms.has(norm(x)));
  };

  // Prefer matching format & identity
  let pool = candidates.filter((c) => c && c.anilist_id && formatOk(c) && idMatch(c));
  if (!pool.length) pool = candidates.filter((c) => c && c.anilist_id && formatOk(c) && titleMatch(c));
  if (!pool.length && mt === 'movie') pool = candidates.filter((c) => c && c.anilist_id && (idMatch(c) || titleMatch(c)));
  if (!pool.length) return null;

  if (mt === 'movie') {
    const mov = pool.find((c) => info.imdbId && String(c.imdb_id || '').toLowerCase() === info.imdbId)
      || pool.find((c) => isMovieFmt(c))
      || pool[0];
    return { anilistId: mov.anilist_id, targetEp: episode, offset: 0, continuous: false };
  }

  // Sort chronologically by start_date
  const byDate = (a, b) => (ymdToNum(a.start_date) || 99999999) - (ymdToNum(b.start_date) || 99999999);
  const tmdbSeasonOf = (c) => {
    const s = c.external_seasons && c.external_seasons.tmdb;
    return s != null ? Number(s) : 0;
  };

  // 1) Exact TMDB season matches (may have multiple cours: e.g. AoT S3 Part 1 + Part 2, AoT S4 Part 1 + Part 2)
  const seasonPool = pool.filter((c) => tmdbSeasonOf(c) === season).sort(byDate);
  if (seasonPool.length) {
    if (seasonPool.length === 1) {
      const c = seasonPool[0];
      return { anilistId: c.anilist_id, targetEp: episode, offset: 0, continuous: false };
    }
    // Multiple cours for the same TMDB season
    if (epDateNum) {
      let running = 0;
      for (let i = 0; i < seasonPool.length; i++) {
        const c = seasonPool[i];
        const st = ymdToNum(c.start_date);
        const en = ymdToNum(c.end_date) || (seasonPool[i + 1] ? ymdToNum(seasonPool[i + 1].start_date) : 99999999);
        const epsTot = Number(c.episodes_total) || 0;
        const inWindow = st && (epDateNum >= st || daysApart(epDateNum, st) <= 7) && (epDateNum <= en || daysApart(epDateNum, en) <= 7);
        if (inWindow) {
          return { anilistId: c.anilist_id, targetEp: Math.max(1, episode - running), offset: running, continuous: false };
        }
        running += epsTot;
      }
    }
    // Fallback without airDate: cumulative episodes_total
    let running = 0;
    for (const c of seasonPool) {
      const epsTot = Number(c.episodes_total) || 999;
      if (episode <= running + epsTot) {
        return { anilistId: c.anilist_id, targetEp: Math.max(1, episode - running), offset: running, continuous: false };
      }
      running += epsTot;
    }
    const last = seasonPool[seasonPool.length - 1];
    return { anilistId: last.anilist_id, targetEp: episode, offset: 0, continuous: false };
  }

  // 2) Date-window match across all candidates when exact TMDB season wasn't tagged (handles Bleach S2, Re:ZERO S2 ext.tmdb=1, long continuous runs)
  if (epDateNum) {
    const sorted = pool.slice().sort(byDate);
    const dated = sorted.find((c) => {
      const st = ymdToNum(c.start_date);
      const en = ymdToNum(c.end_date) || 99999999;
      return st && (epDateNum >= st || daysApart(epDateNum, st) <= 7) && (epDateNum <= en || daysApart(epDateNum, en) <= 7);
    });
    if (dated) {
      const tvdbS = dated.external_seasons && dated.external_seasons.tvdb;
      const isLong = !dated.episodes_total || Number(dated.episodes_total) > 40;
      if (season > 1 && isLong && info.absEp > episode) {
        return { anilistId: dated.anilist_id, targetEp: info.absEp, offset: info.absEp - episode, continuous: true };
      }
      let offset = 0;
      if (tvdbS && Number(tvdbS) > 0) {
        for (const p of sorted) {
          if (p === dated) break;
          if (p.external_seasons && Number(p.external_seasons.tvdb) === Number(tvdbS)) {
            offset += Number(p.episodes_total) || 0;
          }
        }
      }
      const targetEp = (offset > 0 && episode > offset) ? (episode - offset) : episode;
      return { anilistId: dated.anilist_id, targetEp, offset, continuous: false };
    }
  }

  // 3) Continuous entry fallback (external_seasons.tmdb === 0 with episodes > 40 or single main series)
  const contPool = pool.filter((c) => tmdbSeasonOf(c) === 0).sort(byDate);
  if (contPool.length) {
    const picked = contPool.find((c) => Number(c.episodes_total) > 40) || contPool[0];
    const isLong = !picked.episodes_total || Number(picked.episodes_total) > 40 || contPool.length === 1;
    const useAbs = season > 1 && isLong && info.absEp > episode;
    return {
      anilistId: picked.anilist_id,
      targetEp: useAbs ? info.absEp : episode,
      offset: useAbs ? (info.absEp - episode) : 0,
      continuous: useAbs,
    };
  }

  // 4) Final fallback to first candidate
  return { anilistId: pool[0].anilist_id, targetEp: episode, offset: 0, continuous: false };
}

async function locateServers(info, mt, season, episode) {
  const showKey = `${mt}:${info.tmdbId || info.imdbId || info.title}:${season}:${episode}`;
  const cachedShow = SHOW_CACHE.get(showKey);
  if (cachedShow && Date.now() - cachedShow.at < 3600000) {
    const s = await fetchServerList(`/api/flix/${cachedShow.anilistId}/${cachedShow.targetEp}`);
    if (s.length) return s;
  }

  if (info.tmdbId) {
    const direct = await fetchServerList(`/api/flix/0/${episode}?tmdb=${encodeURIComponent(info.tmdbId)}&season=${season}`);
    if (direct.length) return direct;
  }

  if (!info.titles.length) return [];
  const queries = [...info.titles.slice(0, 2)];
  if (mt === 'tv' && season > 1) {
    queries.push(`${info.title} Season ${season}`);
  }
  const uniqueQueries = [...new Set(queries.filter(Boolean))];
  const searchResults = await Promise.all(
    uniqueQueries.map((q) => reqJson(`${BASE_URL}/api/v1/search?q=${encodeURIComponent(q)}&limit=20&offset=0`, { Referer: `${BASE_URL}/` }, 2600))
  );

  const rawItems = searchResults.flatMap((r) => (r && Array.isArray(r.results)) ? r.results : []);
  const slugs = rankSearchSlugs(rawItems, info, mt, season);
  if (!slugs.length) return [];

  const candidates = (await Promise.all(
    slugs.map((slug) => reqJson(`${BASE_URL}/api/v1/anime/${encodeURIComponent(slug)}`, { Referer: `${BASE_URL}/` }, 2500))
  )).filter(Boolean);

  const picked = pickAnimeAndEpisode(candidates, info, mt, season, episode);
  if (!picked) return [];

  let servers = await fetchServerList(`/api/flix/${picked.anilistId}/${picked.targetEp}`);
  if (!servers.length && picked.continuous && picked.targetEp !== episode) {
    servers = await fetchServerList(`/api/flix/${picked.anilistId}/${episode}`);
  }
  if (servers.length) {
    setBounded(SHOW_CACHE, showKey, { at: Date.now(), anilistId: picked.anilistId, targetEp: picked.targetEp }, 300);
  }
  return servers;
}

function extractEmbeds(servers) {
  const seen = new Set();
  const embeds = [];
  for (const s of servers) {
    const link = typeof (s && s.dataLink) === 'string' && /^https?:\/\//i.test(s.dataLink) ? s.dataLink : '';
    if (!link) continue;
    const serverName = String(s.serverName || 'HD-1').trim();
    const key = link.split('?')[0] + '|' + serverName;
    if (seen.has(key)) continue;
    seen.add(key);
    embeds.push({
      link,
      serverName,
      audioType: String(s.dataType || 'sub').toLowerCase(),
    });
  }
  // Prefer HD-2 first (non-IP-locked fetch8 CDN) then HD-1 then others
  embeds.sort((a, b) => {
    const rank = (n) => (/^hd-?2$/i.test(n) ? 0 : /^hd-?1$/i.test(n) ? 1 : 2);
    return rank(a.serverName) - rank(b.serverName);
  });
  return embeds;
}

function toSubtitleTracks(rawSubs) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (rawSubs || []).length; i++) {
    const s = rawSubs[i];
    if (!s || typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url)) continue;
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    const label = String(s.language || 'English').trim();
    out.push({
      id: `ra-${mapSubLang(label)}-${i}`,
      lang: mapSubLang(label),
      url: s.url,
    });
  }
  return out;
}

function isEnglishMediaLine(line) {
  const lang = ((/LANGUAGE="([^"]*)"/.exec(line) || [])[1] || '').toLowerCase();
  const name = ((/NAME="([^"]*)"/.exec(line) || [])[1] || '').toLowerCase();
  return lang.startsWith('en') || name.includes('english');
}

function parseMasterMetadata(manifest) {
  const lines = String(manifest || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let hasSub = false;
  let hasDub = false;
  let audioCount = 0;
  let maxH = 0;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA') && line.includes('TYPE=AUDIO')) {
      audioCount++;
      if (isEnglishMediaLine(line)) hasDub = true;
      else hasSub = true;
    } else if (line.startsWith('#EXT-X-STREAM-INF')) {
      const m = /RESOLUTION=\d+x(\d+)/i.exec(line);
      if (m) maxH = Math.max(maxH, Number(m[1]) || 0);
    }
  }
  if (audioCount === 0) hasSub = true;
  const quality = maxH >= 2000 ? '2160' : maxH >= 1300 ? '1440' : maxH >= 1000 ? '1080' : maxH >= 700 ? '720' : maxH >= 450 ? '480' : '1080';
  return { hasSub, hasDub, quality };
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function decodeXorManifest(text, pkBytes) {
  const s = String(text || '').trim();
  if (!s || s.startsWith('#EXTM3U')) return s;
  if (!pkBytes || !pkBytes.length) return '';
  try {
    const raw = Buffer.from(s, 'base64');
    if (!raw.length) return '';
    const out = Buffer.allocUnsafe(raw.length);
    const plen = pkBytes.length;
    for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ pkBytes[i % plen];
    const decoded = out.toString('utf8');
    return decoded.startsWith('#EXTM3U') ? decoded : '';
  } catch {
    return '';
  }
}

async function decryptFlixcloudEmbedLocal(embedUrl) {
  const page = await reqText(embedUrl, { Referer: `${BASE_URL}/` }, 3200);
  const rawData = page ? (/type:\s*"data",\s*data:\s*(\{[\s\S]*?\})\s*,\s*uses:/.exec(page) || [])[1] : null;
  if (!rawData) return null;

  const data = parseJsObjectLiteral(rawData);
  const t = data && data.obfuscated_crypto_data;
  const seed = data && data.obfuscation_seed;
  const wB64 = data && data.w_payload;
  const subtitles = Array.isArray(data && data.subtitles) ? data.subtitles : [];
  if (!t || !seed || !wB64) return null;

  let h1 = seed;
  for (let i = 0; i < 3; i++) h1 = sha256Hex(h1 + i);
  let h2 = h1;
  for (let i = 0; i < 3; i++) h2 = sha256Hex(h2 + i);

  const cd = t[`cd_${h1.slice(24, 32)}`];
  const ad = cd && cd[`ad_${h1.slice(32, 40)}`];
  const obj = Array.isArray(ad) && ad[0] ? ad[0][`od_${h1.slice(40, 48)}`] : null;
  const frag1B64 = obj && obj[`kf_${h1.slice(8, 16)}`];
  const ivB64 = obj && obj[`ivf_${h1.slice(16, 24)}`];
  const frag2B64 = data[`${h2.slice(0, 16)}_${h2.slice(16, 24)}`];
  const token = data[`${h1.slice(48, 64)}_${h1.slice(56, 64)}`];
  if (!frag1B64 || !ivB64 || !frag2B64 || !token) return null;

  const streamResponse = await reqJson(`${FLIX_BASE}/api/m3u8/${token}`, { Referer: embedUrl }, 3000);
  if (!streamResponse) return null;

  const vidB64 = streamResponse[sha256Hex(token + 'vid').slice(0, 10)];
  const frag3B64 = streamResponse[sha256Hex(token + 'key').slice(0, 10)];
  if (!vidB64 || !frag3B64) return null;

  const frag1 = Buffer.from(frag1B64, 'base64');
  const frag2 = Buffer.from(frag2B64, 'base64');
  const frag3 = Buffer.from(frag3B64, 'base64');
  const iv = Buffer.from(ivB64, 'base64');
  const encVid = Buffer.from(vidB64, 'base64');

  const { instance } = await WebAssembly.instantiate(Buffer.from(wB64, 'base64'), {});
  const mem = instance.exports.memory;
  if (mem.buffer.byteLength === 0) mem.grow(1);
  const M = new Uint8Array(mem.buffer);
  const S = frag1.length;
  const off1 = 1000;
  const off2 = off1 + S;
  const off3 = off2 + S;
  const outOff = off3 + S;
  M.set(frag1, off1);
  M.set(frag2, off2);
  M.set(frag3, off3);
  instance.exports._s(parseInt(seed.slice(0, 8), 16));
  instance.exports._r(off1, off2, off3, outOff, S);
  const keySeed = Buffer.from(M.subarray(outOff, outOff + S));

  const W = Buffer.from(crypto.pbkdf2Sync(keySeed, Buffer.from(seed, 'utf8'), 1000, 32, 'sha256'));
  for (let b = 0; b < 32; b++) W[b] ^= seed.charCodeAt(b % seed.length);
  const aesKey = crypto.createHash('sha256').update(W).digest();
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
  const m3uUrl = Buffer.concat([decipher.update(encVid), decipher.final()]).toString('utf8').trim();
  if (!/^https?:\/\//i.test(m3uUrl)) return null;

  const pkOff = typeof instance.exports._c === 'function' ? instance.exports._c() : 0;
  const pkBytes = pkOff ? Buffer.from(mem.buffer.slice(pkOff, pkOff + 32)) : null;
  return { m3uUrl, pkBytes, subtitles };
}

async function resolveEmbedHls(embedUrl, serverName) {
  try {
    const dec = await decryptFlixcloudEmbedLocal(embedUrl);
    if (!dec || !dec.m3uUrl) return [];

    const rawMaster = await reqText(dec.m3uUrl, { Referer: `${FLIX_BASE}/` }, 3200);
    const manifest = decodeXorManifest(rawMaster, dec.pkBytes);
    if (!manifest || !manifest.includes('#EXTM3U')) return [];

    // Guard against dead fernbucket.cc / lostdreamland.cc 404 HLS segments; allow CF-403 vault/shiver/frost/glint CDNs via proxy relay
    let needsProxy = false;
    const firstChild = manifest.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (firstChild) {
      const childAbs = toAbsUrl(firstChild, dec.m3uUrl);
      if (childAbs) {
        const rawChild = await reqText(childAbs, { Referer: `${FLIX_BASE}/` }, 2600).catch(() => null);
        const childTxt = decodeXorManifest(rawChild, dec.pkBytes);
        const firstSeg = childTxt && childTxt.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
        if (firstSeg) {
          const segAbs = toAbsUrl(firstSeg, childAbs);
          if (segAbs) {
            if (/shivercdn|frostcdn|glintcdn|vault-\d+\./i.test(segAbs)) needsProxy = true;
            try {
              const sr = await fetch(segAbs, {
                method: 'GET',
                headers: Object.assign({ Range: 'bytes=0-1' }, FLIX_HEADERS),
                redirect: 'follow',
                signal: AbortSignal.timeout(2200),
              });
              if (sr.body && sr.body.cancel) sr.body.cancel().catch(() => {});
              if (sr.status === 404 || sr.status === 410 || sr.status >= 500) return [];
              if (sr.status === 403) needsProxy = true;
            } catch {
              needsProxy = true;
            }
          }
        }
      }
    }

    const meta = parseMasterMetadata(manifest);
    const subs = toSubtitleTracks(dec.subtitles);
    const pkB64 = dec.pkBytes ? dec.pkBytes.toString('base64') : '';
    const out = [];
    if (meta.hasSub) {
      out.push({
        url: dec.m3uUrl,
        rawManifest: manifest,
        pkB64,
        needsProxy,
        langFilter: 'sub',
        quality: meta.quality,
        audio: 'Japanese',
        audioList: ['Japanese'],
        server: serverName,
        type: 'hls',
        headers: FLIX_HEADERS,
        subtitles: subs,
      });
    }
    if (meta.hasDub) {
      out.push({
        url: dec.m3uUrl,
        rawManifest: manifest,
        pkB64,
        needsProxy,
        langFilter: 'dub',
        quality: meta.quality,
        audio: 'English',
        audioList: ['English'],
        server: serverName,
        type: 'hls',
        headers: FLIX_HEADERS,
        subtitles: subs,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function resolveDownloadLink(embedUrl) {
  const embedId = (/\/e\/([a-z0-9]+)/i.exec(embedUrl) || [])[1];
  if (!embedId) return null;

  const payload = await reqText(`${FLIX_BASE}/d/${embedId}/__data.json`, { Accept: '*/*', Referer: `${FLIX_BASE}/` }, 2500);
  if (!payload) return null;

  const fileId = (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(payload) || [])[0];
  const token = (/eyJ[\w-]+\.[\w-]+\.[\w-]+/.exec(payload) || [])[0];
  if (!fileId || !token) return null;

  const fetchHost = (/https:\/\/fetch\d*\.flixcloud\.cc/.exec(payload) || [])[0] || FLIX_BASE;
  const progress = await reqText(`${fetchHost}/download/${fileId}/progress?token=${token}`, { Accept: '*/*', Referer: `${FLIX_BASE}/` }, 2000);
  if (progress && progress.includes('"status":"failed"')) return null;

  const dlUrl = `${fetchHost}/download/${fileId}?token=${token}`;
  const dlHdrs = { Accept: '*/*', Referer: `${FLIX_BASE}/`, 'User-Agent': USER_AGENT };
  try {
    const probe = await fetch(dlUrl, {
      method: 'GET',
      headers: Object.assign({ Range: 'bytes=0-1' }, dlHdrs),
      redirect: 'follow',
      signal: AbortSignal.timeout(1800),
    });
    if (probe.body && probe.body.cancel) probe.body.cancel().catch(() => {});
    if (probe.status === 404 || probe.status === 410 || probe.status === 451) return null;
  } catch {
    /* fail open on timeout/network; /ra/d/ handles playback */
  }

  let sizeBytes = 0;
  let resolution = '1080';
  try {
    const j = JSON.parse(payload);
    const arr = j && j.nodes && j.nodes[1] && Array.isArray(j.nodes[1].data) ? j.nodes[1].data : [];
    for (const v of arr) {
      if (typeof v === 'number' && v > 10000000 && !sizeBytes) sizeBytes = v;
      if (typeof v === 'string' && /^\d{3,4}p$/i.test(v)) resolution = v.replace(/p/i, '');
    }
  } catch {}

  return {
    url: dlUrl,
    quality: resolution,
    size: fmtSize(sizeBytes),
    headers: dlHdrs,
  };
}

function toAbsUrl(ref, base) {
  if (/^https?:\/\//i.test(ref)) return ref;
  try { return new URL(ref, base).href; } catch { return null; }
}

function absolutizeSubPlaylist(playlistText, sourcePlaylistUrl, origin = '', encodeTokenFn = null, proxySegs = false) {
  const targetMatch = /[?&]url=([^&]+)/.exec(sourcePlaylistUrl);
  const base = targetMatch ? decodeURIComponent(targetMatch[1]) : sourcePlaylistUrl;
  const wrapUrl = (abs, isKey = false) => {
    if (!abs) return abs;
    if (origin && encodeTokenFn && !isKey && (proxySegs || /shivercdn|frostcdn|glintcdn|vault-\d+\./i.test(abs))) {
      return `${origin}/t/${encodeTokenFn({ u: abs, r: `${FLIX_BASE}/`, a: USER_AGENT })}`;
    }
    return abs;
  };
  const lines = String(playlistText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const out = lines.map((line) => {
    if (!line.startsWith('#')) return wrapUrl(toAbsUrl(line, base), false) || line;
    if (line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-MAP')) {
      return line.replace(/URI="([^"]+)"/i, (m, uri) => {
        const abs = toAbsUrl(uri, base);
        return abs ? `URI="${wrapUrl(abs, line.startsWith('#EXT-X-KEY'))}"` : m;
      });
    }
    return line;
  });
  return out.join('\n') + '\n';
}

function buildMasterForOrigin(manifest, manifestUrl, langFilter, origin, encodeTokenFn, pkB64 = '', proxySegs = false) {
  const lines = String(manifest || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA') && line.includes('TYPE=AUDIO')) {
      const isEng = isEnglishMediaLine(line);
      if (langFilter === 'dub' && !isEng) continue;
      if (langFilter === 'sub' && isEng) continue;
      const uriM = /URI="([^"]+)"/.exec(line);
      if (uriM) {
        const abs = toAbsUrl(uriM[1], manifestUrl);
        if (abs) {
          const proxyUrl = `${origin}/ra/p/${encodeTokenFn({ u: abs, pk: pkB64 || '', px: proxySegs ? 1 : 0 })}.m3u8`;
          let updated = line.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`);
          updated = updated.replace(/DEFAULT=(?:YES|NO)/i, 'DEFAULT=YES');
          out.push(updated);
          continue;
        }
      }
      out.push(line);
    } else if (!line.startsWith('#')) {
      const abs = toAbsUrl(line, manifestUrl);
      out.push(abs ? `${origin}/ra/p/${encodeTokenFn({ u: abs, pk: pkB64 || '', px: proxySegs ? 1 : 0 })}.m3u8` : line);
    } else {
      out.push(line);
    }
  }
  return out.join('\n') + '\n';
}

async function resolve({ id, type, season, episode, meta } = {}) {
  const isTv = type === 'tv' || type === 'series';
  const mt = isTv ? 'tv' : 'movie';
  const se = isTv ? Math.max(1, Number(season) || 1) : 1;
  const ep = isTv ? Math.max(1, Number(episode) || 1) : 1;

  const ck = `${mt}:${id}:${se}:${ep}`;
  const hit = RC.get(ck);
  if (hit && Date.now() - hit.at < (hit.res && hit.res.streams && hit.res.streams.length ? 180000 : 25000)) {
    return hit.res;
  }

  const t0 = Date.now();
  const info = await toTmdbInfo(id, mt, se, ep, meta);
  if (!info) return { streams: [], title: '', year: '', ms: Date.now() - t0, note: 'no-tmdb' };
  if (!info.isAnimation) return { streams: [], title: info.title, year: info.year, ms: Date.now() - t0, note: 'not-anime' };

  const servers = await locateServers(info, mt, se, ep);
  if (!servers.length) return { streams: [], title: info.title, year: info.year, ms: Date.now() - t0, note: 'no-servers' };

  const embeds = extractEmbeds(servers);
  if (!embeds.length) return { streams: [], title: info.title, year: info.year, ms: Date.now() - t0, note: 'no-embeds' };

  // Deduplicate MKV download resolution by embedId (HD-1 ?v=1 and HD-2 ?v=2 share the same embedId)
  const uniqueEmbedIds = [];
  const seenEmbedIds = new Set();
  for (const emb of embeds) {
    const eid = (/\/e\/([a-z0-9]+)/i.exec(emb.link) || [])[1];
    if (eid && !seenEmbedIds.has(eid)) {
      seenEmbedIds.add(eid);
      uniqueEmbedIds.push({ embedId: eid, link: emb.link, audioType: emb.audioType });
    }
  }

  // Deduplicate HLS embeds by base link + v= param (sub & dub share the same embed URL)
  const uniqueHlsEmbeds = [];
  const seenLinks = new Set();
  for (const emb of embeds) {
    if (seenLinks.has(emb.link)) continue;
    seenLinks.add(emb.link);
    uniqueHlsEmbeds.push(emb);
  }

  const dlJobs = uniqueEmbedIds.map((e) => resolveDownloadLink(e.link).then((dl) => ({ dl, audioType: e.audioType })).catch(() => null));
  const hlsJobs = uniqueHlsEmbeds.slice(0, 3).map((e) => resolveEmbedHls(e.link, e.serverName).catch(() => []));

  const rem = Math.max(1500, 6500 - (Date.now() - t0));
  const dlResults = [];
  const hlsResults = [];
  await Promise.race([
    Promise.all([
      Promise.allSettled(dlJobs.map((p) => Promise.resolve(p).then((v) => { if (v) dlResults.push(v); }))),
      Promise.allSettled(hlsJobs.map((p) => Promise.resolve(p).then((v) => { if (Array.isArray(v)) hlsResults.push(v); }))),
    ]),
    new Promise((r) => setTimeout(r, rem)),
  ]);

  const streams = [];
  let sharedSubs = [];
  for (const list of hlsResults) {
    for (const s of list) {
      if (!sharedSubs.length && s.subtitles && s.subtitles.length) sharedSubs = s.subtitles;
      streams.push(s);
    }
  }

  const seenUrls = new Set(streams.map((s) => s.url + '|' + (s.langFilter || '')));
  for (const item of dlResults) {
    if (item && item.dl) {
      const dl = item.dl;
      if (seenUrls.has(dl.url)) continue;
      seenUrls.add(dl.url);
      streams.push({
        url: dl.url,
        quality: dl.quality || '1080',
        audio: 'Dual Audio',
        audioList: ['Japanese', 'English'],
        size: dl.size || '',
        server: 'MKV',
        type: 'mkv',
        headers: dl.headers,
        subtitles: sharedSubs,
      });
    }
  }

  streams.sort((a, b) => {
    const qd = (Number(b.quality) || 0) - (Number(a.quality) || 0);
    if (qd) return qd;
    const rank = (s) => (s.server === 'H-SUB' ? 0 : s.server === 'HD-2' ? 1 : s.server === 'MKV' ? 2 : s.server === 'HD-1' ? 3 : 4);
    return rank(a) - rank(b);
  });

  const result = {
    streams,
    title: info.title,
    year: info.year,
    ms: Date.now() - t0,
    note: streams.length ? '' : 'empty',
  };
  setBounded(RC, ck, { at: Date.now(), res: result }, 200);
  return result;
}

module.exports = {
  resolve,
  reqText,
  absolutizeSubPlaylist,
  buildMasterForOrigin,
  decodeXorManifest,
  decryptFlixcloudEmbedLocal,
  USER_AGENT,
  BASE_URL,
  FLIX_HEADERS,
};
