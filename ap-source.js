#!/usr/bin/env node
'use strict';

/* ap-source.js — Ani.Pm (https://ani.pm) provider for nexa-play4u-addon
 * Direct upstream implementation recovering ALL available ani.pm servers:
 *   1. Settlar (embed.settlar.io) — Sub, Sub HardSub, Dub, Dub HardSub (+ subtitles & real quality)
 *   2. Ani.Pm Local Packages (/api/anime/anipm-server/*.m3u8) when provided
 *   3. Beta Server (beta.cno.to) — Multi-Dub HLS with real audio tracks & qualities
 *   4. MegaPlay Backup (megaplay.buzz -> dec-megaplay) — Sub/Dub HLS + subtitles
 */

const http2 = require('http2');
const { execFile } = require('child_process');
const POOL = (() => { try { return require('./p4u-pool'); } catch (e) { return null; } })();

const BASE_URL = (process.env.AP_BASE || 'https://ani.pm').replace(/\/+$/, '');
const SETTLAR_BASE = 'https://embed.settlar.io';
const MEGAPLAY_BASE = 'https://megaplay.buzz';
const ENC_DEC_API = 'https://enc-dec.app/api';
const CINEMETA_API = 'https://v3-cinemeta.strem.io/meta';
const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_KEY = process.env.TMDB_KEY || '439c478a771f35c05022f9feabcca01c';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const SETTLAR_HEADERS = { 'User-Agent': USER_AGENT, Referer: `${SETTLAR_BASE}/` };

const TMDB_CACHE = new Map();
const CINE_CACHE = new Map();
const SEASON_CACHE = new Map();
const RC = new Map();

const LANG_CODE = {
  eng: 'English', en: 'English',
  jpn: 'Japanese', ja: 'Japanese',
  hin: 'Hindi', hi: 'Hindi',
  ben: 'Bengali', bn: 'Bengali',
  tam: 'Tamil', ta: 'Tamil',
  tel: 'Telugu', te: 'Telugu',
  mal: 'Malayalam', ml: 'Malayalam',
  kan: 'Kannada', kn: 'Kannada',
  kor: 'Korean', ko: 'Korean',
  chi: 'Chinese', zho: 'Chinese', zh: 'Chinese',
  fre: 'French', fra: 'French', fr: 'French',
  ger: 'German', deu: 'German', de: 'German',
  ita: 'Italian', it: 'Italian',
  por: 'Portuguese', pt: 'Portuguese',
  spa: 'Spanish', es: 'Spanish',
  rus: 'Russian', ru: 'Russian',
  ara: 'Arabic', ar: 'Arabic',
  ind: 'Indonesian', id: 'Indonesian',
  may: 'Malay', ms: 'Malay',
  tha: 'Thai', th: 'Thai',
  vie: 'Vietnamese', vi: 'Vietnamese',
};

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

const tokenize = (v) => String(v || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const normalize = (v) => tokenize(v).join('');

function mapSubLang(label) {
  const s = String(label || '').trim().toLowerCase();
  if (/^[a-z]{3}$/.test(s)) return s;
  for (const [k, code] of Object.entries(SUB_ISO)) {
    if (s.includes(k)) return code;
  }
  return 'eng';
}

function mapAudioCode(code) {
  const c = String(code || '').trim().toLowerCase();
  return LANG_CODE[c] || LANG_CODE[c.split(/[-_]/)[0]] || '';
}

function curlText(url, headers = {}, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const sec = Math.max(2, Math.ceil(timeoutMs / 1000));
    const args = ['-sS', '-L', '--max-time', String(sec), '-A', USER_AGENT];
    for (const [k, v] of Object.entries(headers || {})) {
      if (v != null && k.toLowerCase() !== 'user-agent') args.push('-H', `${k}: ${v}`);
    }
    args.push(url);
    execFile('curl', args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs + 500 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      resolve(String(stdout));
    });
  });
}

function h2Get(url, headers = {}, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(url); } catch { return resolve(null); }
    let done = false;
    let client = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { client && client.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      client = http2.connect(parsed.origin);
      client.on('error', () => finish(null));
      const reqHeaders = {
        ':method': 'GET',
        ':path': parsed.pathname + parsed.search,
        'user-agent': USER_AGENT,
      };
      for (const [k, v] of Object.entries(headers || {})) {
        const lk = k.toLowerCase();
        if (lk !== 'user-agent' && v != null) reqHeaders[lk] = String(v);
      }
      const req = client.request(reqHeaders);
      let status = 0;
      const chunks = [];
      let bytes = 0;
      req.on('response', (h) => { status = Number(h[':status']) || 0; });
      req.on('data', (c) => {
        chunks.push(c);
        bytes += c.length;
        if (bytes > 512 * 1024) { try { req.close(); } catch {} finish({ status, text: Buffer.concat(chunks).toString('utf8') }); }
      });
      req.on('end', () => finish({ status, text: Buffer.concat(chunks).toString('utf8') }));
      req.on('error', () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

async function fetchJson(url, referer = `${BASE_URL}/`, timeoutMs = 3500) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: referer },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) return await r.json();
  } catch {}
  if (POOL && POOL.okNodes && POOL.okNodes().length) {
    try {
      const pr = await POOL.pfetch(url, {
        ms: Math.max(2200, timeoutMs),
        ua: USER_AGENT,
        headers: { Accept: 'application/json', Referer: referer },
        noDirect: true,
        hedges: 3,
      });
      if (pr && pr.status >= 200 && pr.status < 300 && pr.body) {
        return JSON.parse(pr.body.toString('utf8'));
      }
    } catch {}
  }
  return null;
}

async function curlJson(url, headers = {}, timeoutMs = 4200) {
  const txt = await curlText(url, Object.assign({ Accept: 'application/json' }, headers), timeoutMs);
  if (!txt || txt.trimStart().startsWith('<')) return null;
  try { return JSON.parse(txt); } catch { return null; }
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
  const j = await fetchJson(`${CINEMETA_API}/${kind}/${encodeURIComponent(imdbId)}.json`, 'https://www.stremio.com/', 2400);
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
  const sData = await fetchJson(`${TMDB_API}/tv/${tmdbId}/season/${se}?api_key=${TMDB_KEY}`, 'https://www.themoviedb.org/', 2200);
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
      primaryTitles: Array.isArray(meta.primaryTitles) && meta.primaryTitles.length ? meta.primaryTitles : [cleanTitle(meta.title || '')],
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
          'https://www.themoviedb.org/',
          2600
        );
        const list = isTv
          ? [...((f && f.tv_results) || []), ...((f && f.movie_results) || [])]
          : [...((f && f.movie_results) || []), ...((f && f.tv_results) || [])];
        if (list[0] && list[0].id) tmdbId = String(list[0].id);
      }
    }

    let data = tmdbId ? await fetchJson(
      `${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=alternative_titles`,
      'https://www.themoviedb.org/',
      2800
    ) : null;

    if (!data && imdbId) {
      const cine = await (cinePromise || fetchCinemeta(imdbId, mt));
      if (cine && cine.name) {
        const isAnimCine = !cine.genres.length || cine.genres.some((g) => /anim/i.test(String(g)));
        if (!isAnimCine) {
          base = { tmdbId: '', isAnimation: false, name: cine.name, primaryTitles: [cine.name], titles: [cine.name], year: cine.year, seasons: [] };
        } else {
          const srch = await fetchJson(`${TMDB_API}/search/${mt}?api_key=${TMDB_KEY}&query=${encodeURIComponent(cine.name)}`, 'https://www.themoviedb.org/', 2500);
          const results = (srch && Array.isArray(srch.results)) ? srch.results : [];
          const want = normalize(cine.name);
          const picked = results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16) && normalize(x.name || x.title) === want)
            || results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16))
            || results[0];
          if (picked && picked.id) {
            tmdbId = String(picked.id);
            data = await fetchJson(
              `${TMDB_API}/${mt}/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=alternative_titles`,
              'https://www.themoviedb.org/',
              2600
            );
          }
          if (!data) {
            base = { tmdbId: '', isAnimation: true, name: cine.name, primaryTitles: [cine.name], titles: [cine.name], year: cine.year, seasons: [] };
          }
        }
      }
    }

    if (!base && !data) return null;
    if (!base && data) {
      const genres = Array.isArray(data.genres) ? data.genres : [];
      const isAnimation = !genres.length || genres.some((g) => g && g.id === 16);
      const alts = (data.alternative_titles && (data.alternative_titles.results || data.alternative_titles.titles)) || [];
      const altTitles = alts.map((e) => e && e.title).filter(Boolean).slice(0, 6);
      const primary = (isTv ? [data.name, data.original_name] : [data.title, data.original_title]).filter(Boolean);
      const titles = [...new Set([...primary, ...altTitles])];
      const date = isTv ? data.first_air_date : data.release_date;
      base = {
        tmdbId,
        isAnimation,
        name: cleanTitle(primary[0] || titles[0] || ''),
        primaryTitles: primary,
        titles,
        year: parseInt(String(date || '').slice(0, 4), 10) || null,
        seasons: Array.isArray(data.seasons) ? data.seasons : [],
      };
    }
    setBounded(TMDB_CACHE, ck, { at: Date.now(), val: base }, 500);
  }

  if (!base.isAnimation || !isTv) return base;

  let epAirDate = '';
  let epAirNum = 0;
  let absEp = ep;
  let tmdbAbsEp = 0;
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
      if (sData.air_date && tmdbAligned) {
        const sy = parseInt(String(sData.air_date).slice(0, 4), 10);
        if (sy) seasonYear = sy;
      }
    }
    if (!tmdbAbsEp && se > 1 && base.seasons && base.seasons.length && !cineAirNum) {
      let sum = 0;
      for (const s of base.seasons) {
        if (s && s.season_number > 0 && s.season_number < se) sum += Number(s.episode_count) || 0;
      }
      if (sum > 0) tmdbAbsEp = sum + ep;
    }
  }
  epAirNum = ymdToNum(epAirDate);
  if (epAirNum) seasonYear = Math.floor(epAirNum / 10000);

  return Object.assign({}, base, {
    year: seasonYear || base.year,
    baseYear: base.year,
    epAirDate,
    epAirNum,
    absEp: tmdbAbsEp || absEp,
  });
}

function usableId(id, anilistId) {
  if (id == null) return null;
  if (id >= 1000000) {
    const parsed = parseInt(anilistId, 10);
    return Number.isNaN(parsed) ? id : parsed;
  }
  return id;
}

function hasSeasonMarker(title, season) {
  if (season < 2) return false;
  const padded = ` ${tokenize(title).join(' ')} `;
  const ordinal = { 2: '2nd', 3: '3rd', 4: '4th', 5: '5th', 6: '6th' }[season];
  const roman = { 2: 'ii', 3: 'iii', 4: 'iv', 5: 'v', 6: 'vi' }[season];
  const forms = [`season ${season}`, ordinal ? `${ordinal} season` : null, roman || null, String(season)].filter(Boolean);
  return forms.some((f) => padded.includes(` ${f} `));
}

function scoreCandidate(candidate, details, isTv, season) {
  const title = candidate.title || '';
  const normCand = normalize(title);
  const candToks = tokenize(title);

  let score = Math.max(0, ...details.titles.map((name) => {
    const normName = normalize(name);
    if (!normName) return 0;
    if (normCand === normName) return 100;
    if (normCand.startsWith(normName) || normName.startsWith(normCand)) return 60;
    const nameToks = tokenize(name);
    const shared = nameToks.filter((t) => candToks.includes(t)).length;
    return Math.round((shared / Math.max(nameToks.length, candToks.length, 1)) * 50);
  }));

  if (details.year && candidate.year) {
    const diff = Math.abs(details.year - candidate.year);
    const isLongRun = (candidate.subCount || candidate.dubCount || 0) > 40;
    const baseDiff = (isLongRun && details.baseYear) ? Math.abs(details.baseYear - candidate.year) : 999;
    const bestDiff = Math.min(diff, baseDiff);
    score += bestDiff === 0 ? 30 : bestDiff === 1 ? 10 : -30;
  }

  const isMovie = String(candidate.type || '').toLowerCase() === 'movie';
  if (isTv && isMovie) score -= 50;
  if (!isTv && isMovie) score += 20;

  if (isTv) {
    const match = title.toLowerCase().match(/season\s*(\d+)|(\d+)(?:st|nd|rd|th)\s*season/);
    const candSeason = match ? parseInt(match[1] || match[2], 10) : null;
    if (season > 1) {
      if (hasSeasonMarker(title, season)) score += 40;
      else if (candSeason != null && candSeason !== season) score -= 40;
    } else if (candSeason && candSeason > 1) {
      score -= 40;
    }
  }
  return score;
}

async function searchAnime(query) {
  if (!query || query.length < 2) return [];
  const data = await fetchJson(`${BASE_URL}/api/anime/search?q=${encodeURIComponent(query)}`, `${BASE_URL}/`, 2800);
  return ((data && data.items) || []).filter((item) => item && item.id != null);
}

async function findAnimeCandidates(details, isTv, season) {
  const queries = [];
  const asciiName = String(details.name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  if (isTv && season > 1) {
    queries.push(`${details.name} season ${season}`);
    if (asciiName && asciiName !== details.name) queries.push(`${asciiName} season ${season}`);
    const ordinal = { 2: '2nd', 3: '3rd', 4: '4th', 5: '5th', 6: '6th' }[season];
    if (ordinal) queries.push(`${details.name} ${ordinal} season`);
  }
  details.primaryTitles.forEach((t) => {
    queries.push(t);
    const at = String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    if (at && at !== t) queries.push(at);
    if (isTv && season > 1) queries.push(`${t} season ${season}`);
  });
  details.titles.slice(0, 3).forEach((t) => queries.push(t));
  const uniqueQueries = [...new Set(queries.filter(Boolean))].slice(0, 5);

  const candidates = (await Promise.all(uniqueQueries.map(searchAnime))).flat();
  const byId = new Map();
  for (const item of candidates) {
    const id = usableId(item.id, item.anilistId);
    if (id != null && !byId.has(id)) byId.set(id, Object.assign({}, item, { id }));
  }

  const scored = [];
  for (const cand of byId.values()) {
    const score = scoreCandidate(cand, details, isTv, season);
    if (score > 39) scored.push({ cand, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4).map((x) => x.cand);
}

async function fetchSeries(id) {
  let series = await fetchJson(`${BASE_URL}/api/anime/series/${id}?routes=e4`, `${BASE_URL}/`, 2800);
  if (!series && id >= 1000000) {
    series = await fetchJson(`${BASE_URL}/api/anime/series/${id - 1000000}?routes=e4`, `${BASE_URL}/`, 2800);
  }
  return series;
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

function buildSubtitles(rawSubs, headers) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (rawSubs || []).length; i++) {
    const s = rawSubs[i];
    const url = String((s && (s.url || s.file)) || '').trim();
    const label = String((s && (s.label || s.lang)) || 'English').trim();
    if (!/^https?:/i.test(url) || /thumbnails\.vtt/i.test(url)) continue;
    const key = url + '|' + label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `ap-${mapSubLang(label)}-${i}`,
      lang: mapSubLang(label),
      url,
      ...(headers ? { headers } : {}),
    });
  }
  return out;
}

async function resolveSettlarVariant(selection, ep, channel, audioLabel, serverLabel, extraNote) {
  const session = await fetchJson(
    `${BASE_URL}/api/anime/settlar/session?selection=${encodeURIComponent(selection)}&provider=anipm&ep=${ep}&channel=${channel}&telemetry=0`,
    `${BASE_URL}/`,
    2800
  );
  const tokM = session && session.embedUrl && /t=([^&]+)/.exec(session.embedUrl);
  if (!tokM) return null;

  const embUrl = `${SETTLAR_BASE}/api/embed/session?t=${tokM[1]}`;
  const curlAttempt = curlJson(embUrl, { Referer: `${SETTLAR_BASE}/embed/v1` }, 2200)
    .then((v) => (v && v.source ? v : Promise.reject(new Error('curl-no-source'))));
  const poolAttempt = (POOL && POOL.pfetch)
    ? POOL.pfetch(embUrl, {
        ms: 2800,
        ua: USER_AGENT,
        headers: { Referer: `${SETTLAR_BASE}/embed/v1`, Accept: 'application/json' },
        noDirect: true,
        hedges: 3,
      }).then((pr) => {
        if (pr && pr.status === 200 && pr.body) {
          const parsed = JSON.parse(pr.body.toString('utf8'));
          if (parsed && parsed.source) return parsed;
        }
        return Promise.reject(new Error('pool-no-source'));
      })
    : Promise.reject(new Error('no-pool'));

  let embed = null;
  try {
    embed = await Promise.any([curlAttempt, poolAttempt]);
  } catch {
    embed = null;
  }
  if (!embed || typeof embed.source !== 'string' || !/^https?:/i.test(embed.source)) return null;

  let quality = '1080';
  let masterTxt = await curlText(embed.source, { Referer: `${SETTLAR_BASE}/` }, 1400);
  if ((!masterTxt || !masterTxt.includes('#EXTM3U')) && POOL && POOL.pfetch) {
    try {
      const mp = await POOL.pfetch(embed.source, {
        ms: 2000,
        ua: USER_AGENT,
        headers: { Referer: `${SETTLAR_BASE}/` },
        noDirect: true,
        hedges: 2,
      });
      if (mp && mp.status === 200 && mp.body) masterTxt = mp.body.toString('utf8');
    } catch {}
  }
  if (masterTxt && masterTxt.includes('#EXTM3U')) {
    const q = parseMasterQuality(masterTxt);
    if (q) quality = q;
  }

  const subtitles = Array.isArray(embed.subtitles) ? buildSubtitles(embed.subtitles, SETTLAR_HEADERS) : [];
  return {
    url: embed.source,
    quality,
    audio: audioLabel,
    audioList: [audioLabel],
    server: serverLabel,
    note: extraNote || '',
    type: 'hls',
    headers: SETTLAR_HEADERS,
    subtitles,
  };
}

async function fetchSettlarLanguage(seriesId, primarySource, ep, lang, packagesShared) {
  const query = `?ep=${ep}&lang=${lang}&backup=1`;
  const altSource = primarySource === 'anilist' ? 'settlar' : 'anilist';
  let bootstrap = await fetchJson(`${BASE_URL}/api/anime/playback-bootstrap/${primarySource}/${seriesId}${query}`, `${BASE_URL}/`, 2600);
  if (!bootstrap || !bootstrap.settlarSelection) {
    bootstrap = await fetchJson(`${BASE_URL}/api/anime/playback-bootstrap/${altSource}/${seriesId}${query}`, `${BASE_URL}/`, 2200);
  }
  if (!bootstrap) return { streams: [], backupUrl: '' };

  const out = [];
  const audioLabel = lang === 'dub' ? 'English' : 'Japanese';
  const pkg = (bootstrap.anipmPackages && bootstrap.anipmPackages.episodes && bootstrap.anipmPackages.episodes[ep])
    || (packagesShared && packagesShared.episodes && packagesShared.episodes[ep])
    || null;

  const tasks = [];
  const selection = typeof bootstrap.settlarSelection === 'string' ? bootstrap.settlarSelection.trim() : '';
  if (selection) {
    tasks.push(resolveSettlarVariant(selection, ep, lang, audioLabel, 'Settlar', ''));
    if (pkg && pkg[`${lang}hard`] === true) {
      tasks.push(resolveSettlarVariant(selection, ep, `${lang}hard`, audioLabel, 'Settlar HardSub', 'Hard Sub'));
    }
  }

  // Also capture Ani.Pm local m3u8 package if present
  if (pkg) {
    const localPath = (lang === 'sub' ? pkg.subMaster : pkg.dubMaster) || pkg.master;
    if (localPath && /^\/api\/anime\/anipm-server\/[^\s?#]+\.m3u8$/.test(localPath)) {
      out.push({
        url: `${BASE_URL}${localPath}`,
        quality: '1080',
        audio: audioLabel,
        audioList: [audioLabel],
        server: 'AniPm Local',
        note: '',
        type: 'hls',
        headers: { 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/` },
        subtitles: [],
      });
    }
  }

  const resolved = await Promise.allSettled(tasks);
  for (const r of resolved) {
    if (r.status === 'fulfilled' && r.value) out.push(r.value);
  }

  const backupUrl = (bootstrap.backupEmbed && bootstrap.backupEmbed.available === true && bootstrap.backupEmbed.url)
    ? String(bootstrap.backupEmbed.url)
    : '';
  return { streams: out, backupUrl };
}

async function fetchBetaStreams(anilistId, ep, wantSub, wantDub) {
  if (!anilistId) return [];
  const [info, qInfo] = await Promise.all([
    fetchJson(`${BASE_URL}/api/anime/beta-server/${anilistId}`, `${BASE_URL}/`, 2500),
    fetchJson(`${BASE_URL}/api/anime/beta-server/${anilistId}/qualities?ep=${ep}`, `${BASE_URL}/`, 2200),
  ]);
  if (!info || info.available !== true) return [];
  if (!Array.isArray(info.episodes) || !info.episodes.includes(ep)) return [];
  if (!((wantSub && info.sub === true) || (wantDub && info.dub === true))) return [];
  if (!info.path || !info.origin) return [];

  const watchPath = String(info.path).replace(/^\/watch\//, '');
  const split = watchPath.lastIndexOf('-');
  if (split <= 0) return [];

  const origin = String(info.origin).replace(/\/+$/, '');
  const slug = watchPath.substring(0, split);
  const betaId = watchPath.substring(split + 1);
  const masterUrl = `${origin}/hls/${betaId}-${slug}/E${String(ep).padStart(4, '0')}/master.m3u8`;

  let masterTxt = '';
  const h2 = await h2Get(masterUrl, { Referer: `${origin}/` }, 2600);
  if (h2 && h2.status === 200 && h2.text.includes('#EXTM3U')) {
    masterTxt = h2.text;
  } else {
    const ct = await curlText(masterUrl, { Referer: `${origin}/` }, 2600);
    if (ct && ct.includes('#EXTM3U')) masterTxt = ct;
  }
  if (!masterTxt) return [];

  let quality = '';
  if (qInfo && Array.isArray(qInfo.heights) && qInfo.heights.length) {
    const maxH = Math.max(...qInfo.heights.map((x) => Number(x) || 0));
    if (maxH >= 1000) quality = '1080';
    else if (maxH >= 700) quality = '720';
    else if (maxH >= 450) quality = '480';
  }
  if (!quality) quality = parseMasterQuality(masterTxt) || '1080';

  const audioList = [...new Set(
    (Array.isArray(info.audio) ? info.audio : [])
      .map(mapAudioCode)
      .filter(Boolean)
  )];
  if (!audioList.length) {
    if (info.dub) audioList.push('English');
    if (info.sub) audioList.push('Japanese');
  }
  const audioLabel = audioList.length > 2 ? 'Multi Audio' : (audioList.join(' / ') || 'Multi');

  return [{
    url: masterUrl,
    quality,
    audio: audioLabel,
    audioList,
    server: 'Beta',
    note: '',
    type: 'hls',
    headers: { 'User-Agent': USER_AGENT, Referer: `${origin}/` },
    subtitles: [],
  }];
}

async function resolveMegaPlayUrl(embedUrl, lang) {
  if (!embedUrl || !/^https:\/\/megaplay\.buzz\//i.test(embedUrl)) return null;
  try {
    const htmlRes = await fetch(embedUrl, {
      headers: { 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/` },
      signal: AbortSignal.timeout(2500),
    });
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const mpId = html.match(/data-id=["']([^"']+)["']/)?.[1];
    if (!mpId) return null;

    const src = await fetchJson(
      `${MEGAPLAY_BASE}/stream/getSources?id=${encodeURIComponent(mpId)}`,
      embedUrl,
      2400
    );
    if (!src || typeof src.enc !== 'string' || !src.enc) return null;

    const decRes = await fetch(`${ENC_DEC_API}/dec-megaplay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ text: src.enc }),
      signal: AbortSignal.timeout(2400),
    });
    if (!decRes.ok) return null;
    const dec = await decRes.json();
    const fileUrl = dec && dec.status === 200 && dec.result && dec.result.file;
    if (!fileUrl || !/^https?:/i.test(fileUrl)) return null;

    const audioLabel = lang === 'dub' ? 'English' : 'Japanese';
    const mpHeaders = { 'User-Agent': USER_AGENT, Referer: `${MEGAPLAY_BASE}/` };
    const subtitles = Array.isArray(src.tracks) ? buildSubtitles(src.tracks, mpHeaders) : [];

    let quality = '1080';
    try {
      const mRes = await fetch(fileUrl, { headers: mpHeaders, signal: AbortSignal.timeout(1600) });
      if (mRes.ok) {
        const q = parseMasterQuality(await mRes.text());
        if (q) quality = q;
      }
    } catch {}

    return {
      url: fileUrl,
      quality,
      audio: audioLabel,
      audioList: [audioLabel],
      server: 'MegaPlay',
      note: '',
      type: 'hls',
      headers: mpHeaders,
      subtitles,
    };
  } catch {
    return null;
  }
}

async function resolve({ id, type, season, episode, meta } = {}) {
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
  const details = await resolveTmdbDetails(id, mt, se, ep, meta);
  if (!details || !details.titles.length) {
    return { streams: [], title: (details && details.name) || '', year: '', ms: Date.now() - t0, note: 'no-tmdb' };
  }
  if (!details.isAnimation) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'not-anime' };
  }

  const cands = await findAnimeCandidates(details, isTv, se);
  if (!cands.length) {
    return { streams: [], title: details.name, year: String(details.year || ''), ms: Date.now() - t0, note: 'no-match' };
  }

  let anime = cands[0];
  let series = await fetchSeries(anime.id);
  let episodes = (series && series.episodes) || [];

  const matchEpInList = (list, targetNum) => {
    if (!Array.isArray(list) || !list.length) return null;
    if (details.epAirNum) {
      let bestByDate = null;
      let bestDiff = 4;
      for (const item of list) {
        if (!item || !item.aired) continue;
        const diff = daysApart(ymdToNum(item.aired), details.epAirNum);
        if (diff < bestDiff) { bestDiff = diff; bestByDate = item; }
      }
      if (bestByDate) return bestByDate;
    }
    if (isTv && se > 1 && details.absEp > targetNum && list.length > 40) {
      const byAbs = list.find((e) => e && e.number === details.absEp);
      if (byAbs) return byAbs;
    }
    return list.find((e) => e && e.number === targetNum) || null;
  };

  let epEntry = matchEpInList(episodes, ep);
  if (isTv && !epEntry && cands.length > 1) {
    let offsetSoFar = episodes.length || 0;
    const altSeriesList = await Promise.all(cands.slice(1).map((c) => fetchSeries(c.id).catch(() => null)));
    for (let i = 0; i < altSeriesList.length; i++) {
      const altC = cands[i + 1];
      const altS = altSeriesList[i];
      const altEps = (altS && altS.episodes) || [];
      let hit = matchEpInList(altEps, Math.max(1, ep - offsetSoFar));
      if (!hit && ep > 1) hit = matchEpInList(altEps, ep);
      if (hit) {
        anime = altC;
        series = altS;
        episodes = altEps;
        epEntry = hit;
        break;
      }
      offsetSoFar += altEps.length || 0;
    }
  }

  const resolvedEp = (epEntry && Number(epEntry.number)) || (isTv && se > 1 && details.absEp > ep && episodes.length > 40 ? details.absEp : ep);
  const seriesId = series && series.id != null ? series.id : anime.id;
  const primarySource = (series && series.source) || anime.source || 'settlar';
  const anilistId = String((series && series.anilistId) || anime.anilistId || '').trim();
  const malId = String((series && series.malId) || anime.malId || '').trim();

  if (episodes.length && !epEntry) {
    return { streams: [], title: details.name || anime.title || '', year: String(details.year || anime.year || ''), ms: Date.now() - t0, note: 'no-ep' };
  }

  let languages = epEntry
    ? ['sub', 'dub'].filter((l) => epEntry[l] === true)
    : ['sub', 'dub'].filter((l) => (anime[`${l}Count`] || 0) > 0);
  if (!languages.length) languages = ['sub', 'dub'];

  const jobs = languages.map((lang) => fetchSettlarLanguage(seriesId, primarySource, resolvedEp, lang, null).catch(() => ({ streams: [], backupUrl: '' })));
  if (anilistId) {
    // Beta server (flashpod.top 502 / beta.cno.to 403) is disabled by default unless AP_BETA=1
    if (process.env.AP_BETA === '1') {
      jobs.push(
        fetchBetaStreams(anilistId, resolvedEp, languages.includes('sub'), languages.includes('dub'))
          .then((streams) => ({ streams, backupUrl: '' }))
          .catch(() => ({ streams: [], backupUrl: '' }))
      );
    }
    // Probe MegaPlay directly in parallel for sub/dub
    for (const lang of languages) {
      jobs.push(
        resolveMegaPlayUrl(`${MEGAPLAY_BASE}/stream/ani/${anilistId}/${resolvedEp}/${lang}`, lang)
          .then((s) => ({ streams: s ? [s] : [], backupUrl: '' }))
          .catch(() => ({ streams: [], backupUrl: '' }))
      );
    }
  } else if (malId) {
    for (const lang of languages) {
      jobs.push(
        resolveMegaPlayUrl(`${MEGAPLAY_BASE}/stream/mal/${malId}/${resolvedEp}/${lang}`, lang)
          .then((s) => ({ streams: s ? [s] : [], backupUrl: '' }))
          .catch(() => ({ streams: [], backupUrl: '' }))
      );
    }
  }

  const remainingBudget = Math.max(1500, 6500 - (Date.now() - t0));
  const rawStreams = [];
  const backupUrls = [];
  await Promise.race([
    Promise.allSettled(jobs.map((p) => Promise.resolve(p).then((val) => {
      if (val) {
        if (Array.isArray(val.streams)) rawStreams.push(...val.streams);
        if (val.backupUrl) backupUrls.push(val.backupUrl);
      }
    }))),
    new Promise((r) => setTimeout(r, remainingBudget)),
  ]);

  // If bootstrap returned a s-2 backupEmbed URL not already covered by ani/mal MegaPlay
  if (!rawStreams.some((s) => s.server === 'MegaPlay') && backupUrls.length && (Date.now() - t0) < 5600) {
    const extraMp = await Promise.allSettled(backupUrls.slice(0, 2).map((u) => {
      const lang = /\/dub$/i.test(u) ? 'dub' : 'sub';
      return resolveMegaPlayUrl(u, lang);
    }));
    for (const r of extraMp) {
      if (r.status === 'fulfilled' && r.value) rawStreams.push(r.value);
    }
  }

  const seenUrls = new Set();
  const streams = [];
  for (const s of rawStreams) {
    if (!s || !s.url || seenUrls.has(s.url)) continue;
    seenUrls.add(s.url);
    streams.push(s);
  }

  const orderServer = { Beta: 0, Settlar: 1, 'Settlar HardSub': 2, MegaPlay: 3, 'AniPm Local': 4 };
  streams.sort((a, b) => {
    const qd = (Number(b.quality) || 0) - (Number(a.quality) || 0);
    if (qd) return qd;
    return (orderServer[a.server] ?? 9) - (orderServer[b.server] ?? 9);
  });

  const result = {
    streams,
    title: details.name || cleanTitle(anime.title || ''),
    year: String(details.year || anime.year || ''),
    epTitle: (epEntry && epEntry.title && !/^Episode \d+$/i.test(epEntry.title)) ? epEntry.title : '',
    ms: Date.now() - t0,
    note: streams.length ? '' : 'empty',
  };
  setBounded(RC, ck, { at: Date.now(), res: result }, 200);
  return result;
}

module.exports = { resolve, h2Get, curlText, USER_AGENT, BASE_URL, SETTLAR_BASE };
