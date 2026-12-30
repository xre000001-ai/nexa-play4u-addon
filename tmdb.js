'use strict';

const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_KEY = process.env.TMDB_KEY || process.env.TMDB_API_KEY || '439c478a771f35c05022f9feabcca01c';
const CINEMETA_API = 'https://v3-cinemeta.strem.io/meta';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const _cache = new Map();
const _epCache = new Map();
const _seasonCache = new Map();
const _inflight = new Map();
const _cineCache = new Map();
const _cineInflight = new Map();
const CACHE_TTL = 6 * 3600 * 1000;

const ISO_LANG_NAMES = {
  en: 'English', ja: 'Japanese', ko: 'Korean', hi: 'Hindi', bn: 'Bengali',
  es: 'Spanish', fr: 'French', de: 'German', zh: 'Chinese', cn: 'Chinese',
  ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', mr: 'Marathi',
  pa: 'Punjabi', gu: 'Gujarati', ur: 'Urdu', ar: 'Arabic', tr: 'Turkish',
  ru: 'Russian', pt: 'Portuguese', it: 'Italian', th: 'Thai', id: 'Indonesian',
  vi: 'Vietnamese', tl: 'Tagalog', fa: 'Persian', pl: 'Polish', nl: 'Dutch',
  sv: 'Swedish', no: 'Norwegian', da: 'Danish', fi: 'Finnish', uk: 'Ukrainian',
};

function langNameFromIso(code) {
  const c = String(code || '').trim().toLowerCase().split(/[-_]/)[0];
  return ISO_LANG_NAMES[c] || '';
}

function trimMap(map, max = 500) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function cleanTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

async function getJson(url, timeoutMs = 3000) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function getCinemetaJson(cineType, imdbId, timeoutMs = 2000) {
  if (!imdbId || !/^tt\d+/i.test(imdbId)) return null;
  const key = `${cineType}:${imdbId.toLowerCase()}`;
  const cached = _cineCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.data;
  const inflight = _cineInflight.get(key);
  if (inflight) return inflight;
  const p = getJson(`${CINEMETA_API}/${cineType}/${encodeURIComponent(imdbId.toLowerCase())}.json`, timeoutMs)
    .then((data) => {
      if (data && data.meta) {
        trimMap(_cineCache, 400);
        _cineCache.set(key, { at: Date.now(), data });
      }
      return data;
    })
    .catch(() => null)
    .finally(() => {
      if (_cineInflight.get(key) === p) _cineInflight.delete(key);
    });
  _cineInflight.set(key, p);
  return p;
}

async function getTmdbSeason(tmdbId, se, timeoutMs = 2000) {
  if (!tmdbId || !se || se < 1) return null;
  const key = `${tmdbId}:${se}`;
  const cached = _seasonCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.data;
  const data = await getJson(`${TMDB_API}/tv/${tmdbId}/season/${se}?api_key=${TMDB_KEY}`, timeoutMs).catch(() => null);
  if (data && Array.isArray(data.episodes)) {
    trimMap(_seasonCache, 400);
    _seasonCache.set(key, { at: Date.now(), data });
  }
  return data;
}

function parseStremioId(type, rawId) {
  let idStr = String(rawId || '').trim();
  try { idStr = decodeURIComponent(idStr).trim(); } catch { /* keep raw */ }
  const isSeries = type === 'series' || type === 'tv';
  const parts = idStr.split(':');
  const tmdbMatch = /^tmdb(\d+)$/i.exec(parts[0]);
  if (parts[0] === 'tmdb' && parts[1]) {
    return {
      tmdbId: parts[1],
      imdbId: null,
      isSeries,
      season: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
      episode: isSeries && parts[3] ? parseInt(parts[3], 10) : null,
    };
  }
  if (tmdbMatch) {
    return {
      tmdbId: tmdbMatch[1],
      imdbId: null,
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  if (/^tt\d+/i.test(parts[0])) {
    return {
      tmdbId: null,
      imdbId: parts[0].toLowerCase(),
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  if (/^\d+$/.test(parts[0])) {
    return {
      tmdbId: parts[0],
      imdbId: null,
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  if (parts[0] === 'kitsu' && /^\d+$/.test(parts[1] || '')) {
    const sNum = parts.length >= 4 && parts[2] ? parseInt(parts[2], 10) : 1;
    const eNum = parts.length >= 4 && parts[3] ? parseInt(parts[3], 10) : (parts[2] ? parseInt(parts[2], 10) : 1);
    return {
      tmdbId: null,
      imdbId: null,
      kitsuId: parts[1],
      isSeries,
      season: isSeries ? sNum : null,
      episode: isSeries ? eNum : null,
    };
  }
  return null;
}

function detectIsAnimation(tmdbObj, cineMeta) {
  if (tmdbObj) {
    if (Array.isArray(tmdbObj.genre_ids) && tmdbObj.genre_ids.length) {
      return tmdbObj.genre_ids.includes(16);
    }
    if (Array.isArray(tmdbObj.genres) && tmdbObj.genres.length) {
      return tmdbObj.genres.some((g) => g && (g.id === 16 || /animation/i.test(String(g.name || ''))));
    }
  }
  if (cineMeta && Array.isArray(cineMeta.genres) && cineMeta.genres.length) {
    return cineMeta.genres.some((g) => /animation|anime/i.test(String(g || '')));
  }
  return null;
}

function seasonsFromCinemeta(videos) {
  if (!Array.isArray(videos) || !videos.length) return [];
  const counts = new Map();
  for (const v of videos) {
    const s = Number(v && v.season);
    const e = Number(v && (v.episode || v.number));
    if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(e) || e <= 0) continue;
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season_number, episode_count]) => ({ season_number, episode_count }));
}

function seasonsFromTmdb(tmdbData) {
  if (!tmdbData || !Array.isArray(tmdbData.seasons)) return [];
  return tmdbData.seasons
    .filter((s) => s && Number(s.season_number) > 0 && Number(s.episode_count) > 0)
    .map((s) => ({
      season_number: Number(s.season_number),
      episode_count: Number(s.episode_count),
      air_date: s.air_date || '',
      name: s.name || '',
    }))
    .sort((a, b) => a.season_number - b.season_number);
}

async function resolveEpDetails(tmdbId, imdbId, season, episode) {
  if (!season || !episode) return { title: '', runtime: 0, seasonData: null };
  const epKey = `${tmdbId || imdbId}:${season}:${episode}`;
  const cached = _epCache.get(epKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.val;

  let epTitle = '';
  let epRuntime = 0;
  let seasonData = null;

  if (tmdbId) {
    seasonData = await getTmdbSeason(tmdbId, season, 1800).catch(() => null);
    if (seasonData && Array.isArray(seasonData.episodes)) {
      const epObj = seasonData.episodes.find((x) => Number(x.episode_number) === Number(episode))
        || seasonData.episodes[Number(episode) - 1];
      if (epObj) {
        if (epObj.name) epTitle = cleanTitle(epObj.name);
        if (Number(epObj.runtime)) epRuntime = Number(epObj.runtime);
      }
    }
  }
  if (!epTitle && imdbId && /^tt\d+/i.test(imdbId)) {
    const c = await getCinemetaJson('series', imdbId, 1600);
    const vid = c && c.meta && Array.isArray(c.meta.videos)
      ? c.meta.videos.find((v) => Number(v.season) === Number(season) && Number(v.episode || v.number) === Number(episode))
      : null;
    if (vid && (vid.title || vid.name)) epTitle = cleanTitle(vid.title || vid.name);
  }
  const val = { title: epTitle, runtime: epRuntime, seasonData };
  if (epTitle || epRuntime) {
    trimMap(_epCache, 800);
    _epCache.set(epKey, { at: Date.now(), val });
  }
  return val;
}

async function resolveMeta(type, rawId) {
  const parsed = parseStremioId(type, rawId);
  if (!parsed) return null;
  if (parsed.isSeries && (!parsed.season || !parsed.episode)) return null;

  const inflightKey = `${parsed.isSeries ? 'tv' : 'movie'}:${parsed.tmdbId || parsed.imdbId || ('kitsu:' + parsed.kitsuId)}:${parsed.season || 0}:${parsed.episode || 0}`;
  const existing = _inflight.get(inflightKey);
  if (existing) return existing;

  const job = (async () => {
    const earlyEpP = (parsed.isSeries && (parsed.tmdbId || parsed.imdbId))
      ? resolveEpDetails(parsed.tmdbId, parsed.imdbId, parsed.season, parsed.episode).catch(() => ({ title: '', runtime: 0, seasonData: null }))
      : Promise.resolve({ title: '', runtime: 0, seasonData: null });

    const cacheKey = `${parsed.isSeries ? 'tv' : 'movie'}:${parsed.tmdbId || parsed.imdbId || ('kitsu:' + parsed.kitsuId)}`;
    const cached = _cache.get(cacheKey);
    let base = cached && Date.now() - cached.at < CACHE_TTL ? cached.data : null;

    if (!base) {
      let tmdbId = parsed.tmdbId;
      let imdbId = parsed.imdbId;
      let cineEarly = null;

      if (!tmdbId && !imdbId && parsed.kitsuId) {
        try {
          const kzRes = await fetch(`https://kitsu.io/api/edge/anime/${encodeURIComponent(parsed.kitsuId)}`, {
            headers: { Accept: 'application/vnd.api+json', 'User-Agent': UA },
            signal: AbortSignal.timeout(2400),
          }).catch(() => null);
          const kz = kzRes && kzRes.ok ? await kzRes.json().catch(() => null) : null;
          const attr = kz && kz.data && kz.data.attributes ? kz.data.attributes : null;
          if (attr) {
            const titles = attr.titles || {};
            const kTitle = cleanTitle(titles.en || titles.en_us || attr.canonicalTitle || titles.en_jp || '');
            const kYear = parseInt(String(attr.startDate || '').slice(0, 4), 10) || null;
            if (kTitle) {
              const mt = parsed.isSeries ? 'tv' : 'movie';
              const yParam = kYear ? (parsed.isSeries ? `&first_air_date_year=${kYear}` : `&year=${kYear}`) : '';
              const srch = await getJson(`${TMDB_API}/search/${mt}?api_key=${TMDB_KEY}&query=${encodeURIComponent(kTitle)}${yParam}`, 2200).catch(() => null);
              const results = (srch && Array.isArray(srch.results)) ? srch.results : [];
              const want = kTitle.toLowerCase().replace(/[^a-z0-9]+/g, '');
              const exact = results.find((x) => {
                const xn = cleanTitle(x && (x.name || x.title) || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                const xo = cleanTitle(x && (x.original_name || x.original_title) || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                return xn === want || xo === want;
              });
              const hit = exact || results[0];
              if (hit && hit.id) tmdbId = String(hit.id);
              else {
                cineEarly = { meta: { name: kTitle, year: kYear || '', genres: ['Animation', 'Anime'], videos: [] } };
              }
            }
          }
        } catch (_) {}
      }

      if (!tmdbId && imdbId) {
        const mt = parsed.isSeries ? 'tv' : 'movie';
        const findP = getJson(`${TMDB_API}/find/${encodeURIComponent(imdbId)}?api_key=${TMDB_KEY}&external_source=imdb_id`, 2200).catch(() => null);
        const cineP = getCinemetaJson(parsed.isSeries ? 'series' : 'movie', imdbId, 2000).catch(() => null);

        // Fast race: as soon as TMDB /find arrives (+ up to 120ms for Cinemeta epTitle/seasons), build full base immediately!
        const [find, cine] = await new Promise((resolve) => {
          let settled = false, fDone = false, cDone = false, fVal = null, cVal = null, grace = null;
          const fin = () => { if (settled) return; settled = true; if (grace) clearTimeout(grace); resolve([fVal, cVal]); };
          findP.then((v) => {
            fDone = true; fVal = v;
            if (cDone) return fin();
            const list = v ? (parsed.isSeries ? v.tv_results : v.movie_results) : null;
            const hit = (list && list[0]) || (v && v.movie_results && v.movie_results[0]) || (v && v.tv_results && v.tv_results[0]);
            if (hit && hit.id) { if (!grace) grace = setTimeout(fin, 120); }
          });
          cineP.then((v) => {
            cDone = true; cVal = v;
            if (fDone) return fin();
            if (v && v.meta && v.meta.name && !grace) grace = setTimeout(fin, 450);
          });
        });

        cineEarly = cine;
        let findHit = null;
        if (find) {
          const list = parsed.isSeries ? find.tv_results : find.movie_results;
          const hit = (list && list[0]) || (find.movie_results && find.movie_results[0]) || (find.tv_results && find.tv_results[0]);
          if (hit && hit.id) { tmdbId = String(hit.id); findHit = hit; }
        }

        if (findHit) {
          const cineMeta = cineEarly && cineEarly.meta ? cineEarly.meta : null;
          const title = cleanTitle(findHit.title || findHit.name || '');
          const originalTitle = cleanTitle(findHit.original_title || findHit.original_name || title);
          const date = findHit.release_date || findHit.first_air_date || '';
          const primary = [];
          for (const n of [title, originalTitle, cineMeta && cleanTitle(cineMeta.name)]) {
            if (n && !primary.includes(n)) primary.push(n);
          }
          base = {
            tmdbId,
            imdbId,
            title,
            originalTitle,
            originalLanguage: langNameFromIso(findHit.original_language),
            primaryTitles: primary,
            names: [...primary],
            year: parseInt(date.slice(0, 4), 10) || parseInt(String((cineMeta && (cineMeta.releaseInfo || cineMeta.year)) || '').slice(0, 4), 10) || null,
            runtime: parsed.isSeries ? (parseInt(cineMeta && cineMeta.runtime, 10) || 24) : (parseInt(cineMeta && cineMeta.runtime, 10) || null),
            isAnimation: detectIsAnimation(findHit, cineMeta),
            seasons: parsed.isSeries && cineMeta && Array.isArray(cineMeta.videos) ? seasonsFromCinemeta(cineMeta.videos) : [],
            cineVideos: parsed.isSeries && cineMeta && Array.isArray(cineMeta.videos)
              ? cineMeta.videos.filter((v) => v && (Number(v.season) || 0) >= 1)
                  .sort((a, b) => (Number(a.season) - Number(b.season)) || ((Number(a.episode) || Number(a.number) || 0) - (Number(b.episode) || Number(b.number) || 0)))
              : [],
          };
          // Background enrichment for alternative_titles & full seasons without blocking stream startup
          const enrichPath = parsed.isSeries
            ? `/tv/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=external_ids,alternative_titles`
            : `/movie/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=external_ids,alternative_titles`;
          getJson(`${TMDB_API}${enrichPath}`, 2000).then((td) => {
            if (!td || (!td.title && !td.name)) return;
            const alts = (td.alternative_titles && (td.alternative_titles.results || td.alternative_titles.titles)) || [];
            const altTitles = alts.map((e) => e && cleanTitle(e.title)).filter(Boolean).slice(0, 6);
            base.names = [...new Set([...base.primaryTitles, ...altTitles])];
            if (parsed.isSeries) {
              const sList = seasonsFromTmdb(td);
              if (sList.length) base.seasons = sList;
            }
            if (td.runtime) base.runtime = td.runtime;
          }).catch(() => {});
        } else if (!tmdbId && cine && cine.meta && cine.meta.name) {
          // Fallback: Cinemeta title -> TMDB search (for unlinked IMDb anime like Dragon Ball Z)
          const cineMeta = cine.meta;
          const isAnimCine = !Array.isArray(cineMeta.genres) || !cineMeta.genres.length
            || cineMeta.genres.some((g) => /anim/i.test(String(g)));
          if (isAnimCine) {
            const srch = await getJson(`${TMDB_API}/search/${mt}?api_key=${TMDB_KEY}&query=${encodeURIComponent(cineMeta.name)}`, 1800).catch(() => null);
            const results = (srch && Array.isArray(srch.results)) ? srch.results : [];
            const want = cleanTitle(cineMeta.name).toLowerCase().replace(/[^a-z0-9]+/g, '');
            const picked = results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16) && String(x.name || x.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '') === want)
              || results.find((x) => Array.isArray(x.genre_ids) && x.genre_ids.includes(16))
              || results[0];
            if (picked && picked.id) tmdbId = String(picked.id);
          }
        }
      }

      let tmdbData = null;
      if (!base && tmdbId) {
        const path = parsed.isSeries
          ? `/tv/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=external_ids,alternative_titles`
          : `/movie/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=external_ids,alternative_titles`;
        tmdbData = await getJson(`${TMDB_API}${path}`, 1500).catch(() => null);
      }

      if (!base && !cineEarly && imdbId) {
        cineEarly = await getCinemetaJson(parsed.isSeries ? 'series' : 'movie', imdbId, 1500).catch(() => null);
      }
      const cineMeta = cineEarly && cineEarly.meta ? cineEarly.meta : null;

      if (!base && tmdbData && (tmdbData.title || tmdbData.name)) {
        const title = cleanTitle(tmdbData.title || tmdbData.name || '');
        const originalTitle = cleanTitle(tmdbData.original_title || tmdbData.original_name || title);
        const date = tmdbData.release_date || tmdbData.first_air_date || '';
        const alts = (tmdbData.alternative_titles && (tmdbData.alternative_titles.results || tmdbData.alternative_titles.titles)) || [];
        const altTitles = alts.map((e) => e && cleanTitle(e.title)).filter(Boolean).slice(0, 6);
        const primary = [];
        for (const n of [title, originalTitle, cineMeta && cleanTitle(cineMeta.name)]) {
          if (n && !primary.includes(n)) primary.push(n);
        }
        const names = [...new Set([...primary, ...altTitles])];
        base = {
          tmdbId: String(tmdbData.id || tmdbId),
          imdbId: imdbId || tmdbData.imdb_id || (tmdbData.external_ids && tmdbData.external_ids.imdb_id) || '',
          title,
          originalTitle,
          originalLanguage: langNameFromIso(tmdbData.original_language),
          primaryTitles: primary,
          names,
          year: parseInt(date.slice(0, 4), 10) || parseInt(String((cineMeta && (cineMeta.releaseInfo || cineMeta.year)) || '').slice(0, 4), 10) || null,
          runtime: parsed.isSeries
            ? ((tmdbData.episode_run_time && tmdbData.episode_run_time[0]) || (parseInt(cineMeta && cineMeta.runtime, 10) || 24))
            : (tmdbData.runtime || (parseInt(cineMeta && cineMeta.runtime, 10) || null)),
          isAnimation: detectIsAnimation(tmdbData, cineMeta),
          seasons: parsed.isSeries ? seasonsFromTmdb(tmdbData) : [],
          cineVideos: parsed.isSeries && cineMeta && Array.isArray(cineMeta.videos)
            ? cineMeta.videos.filter((v) => v && (Number(v.season) || 0) >= 1)
                .sort((a, b) => (Number(a.season) - Number(b.season)) || ((Number(a.episode) || Number(a.number) || 0) - (Number(b.episode) || Number(b.number) || 0)))
            : [],
        };
      } else if (!base && cineMeta && cineMeta.name) {
        const title = cleanTitle(cineMeta.name);
        const yr = parseInt(String(cineMeta.releaseInfo || cineMeta.year || '').slice(0, 4), 10) || null;
        base = {
          tmdbId: tmdbId || '',
          imdbId: imdbId || cineMeta.imdb_id || '',
          title,
          originalTitle: title,
          primaryTitles: [title],
          names: [title],
          year: yr,
          runtime: parsed.isSeries ? 24 : (parseInt(cineMeta.runtime, 10) || null),
          isAnimation: detectIsAnimation(null, cineMeta),
          seasons: parsed.isSeries ? seasonsFromCinemeta(cineMeta.videos) : [],
          cineVideos: parsed.isSeries && Array.isArray(cineMeta.videos)
            ? cineMeta.videos.filter((v) => v && (Number(v.season) || 0) >= 1)
                .sort((a, b) => (Number(a.season) - Number(b.season)) || ((Number(a.episode) || Number(a.number) || 0) - (Number(b.episode) || Number(b.number) || 0)))
            : [],
        };
      }

      if (base) {
        trimMap(_cache, 500);
        _cache.set(cacheKey, { at: Date.now(), data: base });
      }
    }

    if (!base) return null;
    let epDetails = parsed.isSeries
      ? await Promise.race([earlyEpP, new Promise((r) => setTimeout(() => r(null), 220))])
      : { title: '', runtime: 0, seasonData: null };
    if (parsed.isSeries && !epDetails && base.tmdbId && !parsed.tmdbId) {
      epDetails = await Promise.race([
        resolveEpDetails(base.tmdbId, base.imdbId, parsed.season, parsed.episode).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 220)),
      ]);
    }
    const epObj = epDetails || { title: '', runtime: 0, seasonData: null };

    return {
      ...base,
      isSeries: parsed.isSeries,
      season: parsed.season,
      episode: parsed.episode,
      epTitle: epObj.title || '',
      epRuntime: epObj.runtime || base.runtime || 0,
      seasonData: epObj.seasonData || null,
      _epP: parsed.isSeries ? earlyEpP : null,
    };
  })().finally(() => {
    if (_inflight.get(inflightKey) === job) _inflight.delete(inflightKey);
  });

  _inflight.set(inflightKey, job);
  return job;
}

module.exports = {
  resolveMeta,
  getCinemetaJson,
  getTmdbSeason,
  parseStremioId,
};
