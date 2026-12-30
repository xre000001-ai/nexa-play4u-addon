#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════════════════
 * p4u-addon.js — **v3.0.0 · Play4u Only**
 *
 * ★ ইউজারের নির্দেশ: "Play4u
 *   দিয়ে দাও, টার্গেট আলাদা" ⇒ এখানে Play4u
 *
 * আর্কিটেকচার (৩টি ফাইল):
 *   p4u-source.js   → play4u.org স্ক্র্যাপ + সিল-আনসিল + ভ্যারিয়েন্ট তালিকা
 *   p4u-pool.js  → নিজস্ব ফ্রি-প্রক্সি পুল, **প্রোব-টার্গেট = furiosamedia.vip** (Play4u CDN)
 *   এই ফাইল     → Stremio অ্যাডন: Vidy-স্টাইল কার্ড + /t/ রিলে (রিলে সবসময় পুল দিয়ে)
 *
 * কেন রিলে দরকার (প্রমাণ, curl):
 *   furiosamedia.vip/range/… referer=https://play4u.org/ **ছাড়া 302** করে ⇒ প্লেয়ার
 *   সরাসরি টানলে source error। তাই কার্ডের url = আমাদের /t/<token>; রিলে **প্রথমে
 *   প্রক্সি-পুল** দিয়ে টানে (ডেটাসেন্টার IP ব্লক এড়াতে), পুল একেবারে না থাকলে ডাইরেক্ট।
 *   মাস্টার-প্লেলিস্টের প্রতিটি URI-ও /t/ দিয়ে রিরাইট হয় ⇒ ৪টি হপেই referer + IP ঘোরে।
 *
 * কোয়ালিটি: প্লেয়ারের অটো-কোয়ালিটি বন্ধ — মাস্টারের প্রতিটি ভ্যারিয়েন্ট (1080p /
 *   1080p_hevc / 720p / 360p) আলাদা কার্ড, আর রিলে ঠিক ওই ভ্যারিয়েন্টে লক থাকে।
 * ══════════════════════════════════════════════════════════════════════════ */
'use strict';
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');
const ATL = require('./p4u-source');
const TMDB = (() => { try { return require('./tmdb'); } catch (e) { console.error('[tmdb] ' + e.message); return null; } })();
const VN = (() => { try { return require('./vn-source'); } catch (e) { console.error('[vn] ' + e.message); return null; } })();
const AP = (() => { try { return require('./ap-source'); } catch (e) { console.error('[ap] ' + e.message); return null; } })();
const RA = (() => { try { return require('./ra-source'); } catch (e) { console.error('[ra] ' + e.message); return null; } })();
const AK = (() => { try { return require('./ak-source'); } catch (e) { console.error('[ak] ' + e.message); return null; } })();
const POOL = (() => { try { return require('./p4u-pool'); } catch (e) { console.error('[pool] ' + e.message); return null; } })();
const CJ_TMDB_KEY = process.env.TMDB_KEY || process.env.TMDB_API_KEY || '439c478a771f35c05022f9feabcca01c';
const CINEJOY = (() => {
  try {
    return require('./cj-runtime/cinejoy.cjs').create({
      candidateSource: () => (POOL ? POOL.okNodes().map(n => n.px) : []),
      getMetadataJSON: async (p) => {
        const sep = p.includes('?') ? '&' : '?';
        const r = await fetch(`https://api.themoviedb.org/3${p}${sep}api_key=${CJ_TMDB_KEY}`, {
          headers: { Accept: 'application/json', 'User-Agent': ATL.UA },
          signal: AbortSignal.timeout(4500),
        });
        if (!r.ok) throw new Error('tmdb-' + r.status);
        return r.json();
      },
    });
  } catch (e) {
    console.error('[cj] ' + e.message);
    return null;
  }
})();
const VERSION = (() => { try { return require('./package.json').version || '3.0.0'; } catch (e) { return '3.0.0'; } })();
const PORT = Number(process.env.PORT || 7000);
const DEFAULT_PUBLIC = process.env.PUBLIC_URL || 'https://293c2a7d7dd6-nexa.baby-beamup.club';

const SRV_NAME = 'Play4u';
const ADDON_NAME = 'Play4u';

/* ── ডায়াগনস্টিক ───────────────────────────────────────────────────── */
const DIAG = { req: 0, ok: 0, zero: 0, cards: 0, relay: 0, relayFail: 0, viaProxy: 0, viaDirect: 0, junk: 0, locked: 0 };
const BLACK = Object.create(null);   /* host → Set(dead proxy) */

/* ── রিলে টোকেন ─────────────────────────────────────────────────────── */
function encTok(o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); }
function decTok(t) { try { const j = JSON.parse(Buffer.from(t, 'base64url').toString('utf8')); return (j && j.u) ? j : null; } catch (e) { return null; } }

function originOf(req) {
  const pick = v => String(v || '').split(',')[0].trim();
  /* ★ v3.0.1: **মাপা বাস্তবতা** — dokku/ingress হেডার বদলে দেয়:
       local:  host='127.0.0.1:7750'                     ⇒ সোজা ব্যবহার
       prod :  host='localhost:6195', x-forwarded-host='3404d3c5dc63-nexa'
               (ডোমেইন নেই!) ⇒ আগে কার্ডে https://localhost:6195/… তৈরি হচ্ছিল = প্লেয়ারে মৃত।
     সমাধান: PUBLIC_URL থাকলে সেটাই; নইলে ডোমেইন-যুক্ত হেডার; নইলে
     `<x-forwarded-host>.baby-beamup.club` (beamup-এর প্রকৃত পাবলিক ডোমেইন)। */
  if (process.env.PUBLIC_URL) return String(process.env.PUBLIC_URL).replace(/\/+$/, '');
  const xf = pick(req.headers['x-forwarded-host']).replace(/[^a-z0-9.\-:]/gi, '');
  const host = pick(req.headers['host']).replace(/[^a-z0-9.\-:]/gi, '');
  const rawProto = pick(req.headers['x-forwarded-proto']).toLowerCase();
  let proto = (rawProto === 'https' || rawProto === 'http') ? rawProto : ((req.socket && req.socket.encrypted) ? 'https' : 'http');
  const hasDot = v => !!v && v.indexOf('.') > 0;
  const isBare = v => /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(v || '');
  let h;
  if (hasDot(xf)) h = xf;
  else if (hasDot(host) && !isBare(host)) h = host;
  else if (xf) h = xf + '.baby-beamup.club';
  else if (host && !isBare(host)) h = host + '.baby-beamup.club';
  /* ★ v3.0.4: dokku এই অ্যাপে কোনো পাবলিক হোস্টই পাঠায় না (মাপা: host='localhost:6195',
     x-forwarded-host খালি) ⇒ ডিফল্ট পাবলিক-ডোমেইন বেঁধে দিলাম; PUBLIC_URL দিয়ে বদলানো যাবে। */
  else if (DEFAULT_PUBLIC) return DEFAULT_PUBLIC.replace(/\/+$/, '');
  else if (hasDot(host)) h = host;
  else h = 'localhost:' + PORT;
  if (/\.baby-beamup\.club$/i.test(h)) proto = 'https';
  return proto + '://' + h;
}

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store, max-age=0' });
  res.end(b);
}

/* ── কার্ড: **ভিডি-র হুবহু ফরম্যাট** (লাইভ vidy-addon আউটপুট থেকে যাচাই করা) ─────
   ▥ 1080 ▥
   ⧉ Man of Steel | 2013 |
    ⌘ Vidy ⌗ English • Miami
   ⇒ আমাদের:  ⌘ Play4u ⌗ <Language> • <CDN-নাম>
   server-নামটা CDN হোস্ট থেকেই আসে (ফুরিওসা/আপরাইজিং/নিওপালস/গোথাম) — ভিডির
   শহর-নামের মতোই, আর সত্যি (আসলেই ওই এজ থেকে স্ট্রিম আসে)। */
const CDN_NAME = { 'furiosamedia.vip': 'Furiosa', 'uprising.best': 'Uprising', 'neopulse.vip': 'Neopulse', 'gothamnet.vip': 'Gotham' };
function cdnLabel(u) {
  try { const h = new URL(u).host.replace(/^www\./, ''); return CDN_NAME[h] || h.split('.')[0].replace(/^./, c => c.toUpperCase()); } catch (e) { return 'Play4u'; }
}
function card(s, meta, origin, epLabel, epTitle) {
  const q = String(s.quality || '').replace(/[^0-9]/g, '') || 'Auto';
  /* ★★ v3.4 — ভিডির **লাইভ আউটপুট** হুবহু (codepoint ধরে যাচাই করা):
       ▥ 1080 ▥
       ⧉ Game of Thrones | 2011 |
        ⏣ S5E10 • Mother's Mercy      ← U+23E3, লাইনের আগে একটি স্পেস
        ⌘ Play4u ⌗ English • Furiosa  ← U+2318, লাইনের আগে একটি স্পেস
     মুভিতে এপিসোড-লাইন থাকে না। বছর থাকলে `| Year |`, না থাকলে কিছুই না।
     ভাষা = অডিও-ট্র্যাকের নাম (ভিডি যেমন `English` লিখে)। */
  const yTx = meta.year ? ' | ' + meta.year + ' |' : '';
  const lang = String(s.audio || s.lang || 'English').replace(/\s*\(.*\)$/, '').trim() || 'English';
  const epLine = epLabel ? ('\n \u23e3 ' + epLabel + (epTitle ? ' \u2022 ' + epTitle : '')) : '';
  const txt = '\u29c9 ' + (meta.title || 'Play4u') + yTx + epLine + '\n \u2318 ' + ADDON_NAME + ' \u2317 ' + lang + ' \u2022 ' + cdnLabel(s.url);
  const tok = encTok({ u: s.url, r: ATL.REF, a: ATL.UA, p: s.pick || '', x: 1 });
  const H = { 'User-Agent': ATL.UA, Referer: ATL.REF };
  return {
    name: '\u25a5 ' + q + ' \u25a5',
    title: txt,
    description: txt,
    /* ★ v3.5: প্যারেন্ট-অ্যাডন (Vidy) এগুলো পড়ে **নিজের** কার্ড-ফরম্যাট বানায় —
       `_addon`/`_srv`/`_alist` ছাড়া প্যারেন্ট জানতেই পারে না সোর্স Play4u বা অডিও কতগুলো। */
    _addon: ADDON_NAME,
    _srv: cdnLabel(s.url),
    _lang: String(s.audio || 'English'),
    _alist: Array.isArray(s.audioList) ? s.audioList : [],
    _q: q,
    url: origin + '/t/' + tok + '/master.m3u8?cb=' + Date.now().toString(36),
    behaviorHints: {
      notWebReady: false,
      isBingeable: true,
      filename: 'play4u.m3u8',
    },
    bingeGroup: 'p4u|' + q + '|' + lang.toLowerCase(),
  };
}

function vnCard(s, meta, origin, epLabel, epTitle) {
  const q = String(s.quality || '').replace(/[^0-9]/g, '') || 'Auto';
  const yTx = meta.year ? ' | ' + meta.year + ' |' : '';
  const lang = String(s.audio || (meta && meta.originalLanguage) || 'Original').trim() || 'Original';
  const srv = String(s.server || '').trim();
  const epLine = epLabel ? ('\n \u23e3 ' + epLabel + (epTitle ? ' \u2022 ' + epTitle : '')) : '';
  const detail = [lang, s.size].filter(Boolean).join(' \u00b7 ') + (srv ? (' \u2022 ' + srv) : '');
  const txt = '\u29c9 ' + (meta.title || 'VidNest') + yTx + epLine + '\n \u2318 VidNest \u2317 ' + detail;
  const hdr = (s.headers && typeof s.headers === 'object')
    ? Object.assign({}, s.headers)
    : { 'User-Agent': VN ? VN.USER_AGENT : ATL.UA };
  let playUrl = String(s.url);
  if (s.type === 'hls' && /(?:dragonbyte\.cc|dpopdrop\d*\.store)/i.test(playUrl)) {
    playUrl = origin + '/vn/m/' + encTok({ u: playUrl, h: hdr }) + '.m3u8';
  }
  const out = {
    name: '\u25a5 ' + q + ' \u25a5',
    title: txt,
    description: txt,
    _addon: 'VidNest',
    _srv: srv,
    _lang: lang,
    _alist: Array.isArray(s.audioList) ? s.audioList : [lang],
    _q: q,
    url: playUrl,
    headers: hdr,
    behaviorHints: {
      notWebReady: true,
      isBingeable: true,
      ...(s.type === 'hls' ? { filename: 'vidnest.m3u8' } : {}),
      proxyHeaders: { request: hdr },
    },
    bingeGroup: 'vn|' + q + '|' + lang.toLowerCase() + '|' + srv.toLowerCase(),
  };
  if (Array.isArray(s.subtitles) && s.subtitles.length) out.subtitles = s.subtitles;
  return out;
}

const RA_MASTERS = new Map();
function cacheRaMaster(manifestUrl, manifest) {
  const key = crypto.createHash('sha1').update(String(manifestUrl || '')).digest('hex').slice(0, 12);
  if (RA_MASTERS.size >= 300 && !RA_MASTERS.has(key)) RA_MASTERS.delete(RA_MASTERS.keys().next().value);
  RA_MASTERS.set(key, { manifestUrl, manifest, at: Date.now() });
  return key;
}

function wrapProxySubtitles(subs, origin) {
  if (!Array.isArray(subs) || !subs.length) return [];
  return subs.map((sub, i) => {
    if (!sub || !sub.url) return null;
    if (sub.headers && typeof sub.headers === 'object' && Object.keys(sub.headers).length) {
      const tok = encTok({ u: sub.url, h: sub.headers });
      return {
        id: sub.id || `sub-${i}`,
        lang: sub.lang || 'eng',
        url: origin + '/sub/' + tok + '.vtt',
      };
    }
    return {
      id: sub.id || `sub-${i}`,
      lang: sub.lang || 'eng',
      url: String(sub.url),
    };
  }).filter(Boolean);
}

function apCard(s, meta, origin, epLabel, epTitle) {
  const q = String(s.quality || '').replace(/[^0-9]/g, '') || 'Auto';
  const yTx = meta.year ? ' | ' + meta.year + ' |' : '';
  const lang = String(s.audio || 'Japanese').trim() || 'Japanese';
  const srv = String(s.server || '').trim();
  const epLine = epLabel ? ('\n \u23e3 ' + epLabel + (epTitle ? ' \u2022 ' + epTitle : '')) : '';
  const detail = [lang, s.note].filter(Boolean).join(' \u00b7 ') + (srv ? (' \u2022 ' + srv) : '');
  const txt = '\u29c9 ' + (meta.title || 'Ani.Pm') + yTx + epLine + '\n \u2318 Ani.Pm \u2317 ' + detail;
  const hdr = (s.headers && typeof s.headers === 'object')
    ? Object.assign({}, s.headers)
    : { 'User-Agent': AP ? AP.USER_AGENT : ATL.UA, Referer: 'https://embed.settlar.io/' };
  let playUrl = String(s.url);
  let proxiedMaster = false;
  if (srv === 'Beta' || /:\/\/beta\.cno\.to\//i.test(playUrl)) {
    playUrl = origin + '/ap/m/' + encTok({ u: playUrl, r: hdr.Referer || 'https://beta.cno.to/' }) + '.m3u8';
  } else if (/(?:ncdn\.imgnex\.top|fetch\d*\.nexabloom\.top)\//i.test(playUrl)) {
    playUrl = origin + '/t/' + encTok({ u: playUrl, r: hdr.Referer || 'https://megaplay.buzz/', a: hdr['User-Agent'] || ATL.UA }) + '/master.m3u8';
    proxiedMaster = true;
  }
  const out = {
    name: '\u25a5 ' + q + ' \u25a5',
    title: txt,
    description: txt,
    _addon: 'Ani.Pm',
    _srv: srv,
    _lang: lang,
    _alist: Array.isArray(s.audioList) ? s.audioList : [lang],
    _q: q,
    url: playUrl,
    headers: hdr,
    behaviorHints: {
      notWebReady: !proxiedMaster,
      isBingeable: true,
      ...(proxiedMaster ? { filename: 'anipm.m3u8' } : { proxyHeaders: { request: hdr } }),
    },
    bingeGroup: 'ap|' + q + '|' + lang.toLowerCase() + '|' + srv.toLowerCase(),
  };
  const wrappedSubs = wrapProxySubtitles(s.subtitles, origin);
  if (wrappedSubs.length) out.subtitles = wrappedSubs;
  return out;
}

function raCard(s, meta, origin, epLabel, epTitle) {
  const q = String(s.quality || '').replace(/[^0-9]/g, '') || 'Auto';
  const yTx = meta.year ? ' | ' + meta.year + ' |' : '';
  const lang = String(s.audio || 'Japanese').trim() || 'Japanese';
  const srv = String(s.server || '').trim();
  const epLine = epLabel ? ('\n \u23e3 ' + epLabel + (epTitle ? ' \u2022 ' + epTitle : '')) : '';
  const detail = [lang, s.size].filter(Boolean).join(' \u00b7 ') + (srv ? (' \u2022 ' + srv) : '');
  const txt = '\u29c9 ' + (meta.title || 'Re:ANIME') + yTx + epLine + '\n \u2318 Re:ANIME \u2317 ' + detail;
  const hdr = (s.headers && typeof s.headers === 'object')
    ? Object.assign({}, s.headers)
    : { 'User-Agent': RA ? RA.USER_AGENT : ATL.UA, Referer: 'https://flixcloud.cc/' };
  let playUrl = String(s.url);
  if (s.type === 'hls' && s.rawManifest) {
    const key = cacheRaMaster(s.url, s.rawManifest);
    playUrl = origin + '/ra/m/' + encTok({ k: key, u: s.url, l: s.langFilter || 'sub', pk: s.pkB64 || '', px: s.needsProxy ? 1 : 0 }) + '.m3u8';
  } else if (s.type === 'mkv' && /flixcloud\.cc\/download\//i.test(playUrl)) {
    playUrl = origin + '/ra/d/' + encTok({ u: playUrl, h: hdr }) + '.mkv';
  }
  const out = {
    name: '\u25a5 ' + q + ' \u25a5',
    title: txt,
    description: txt,
    _addon: 'Re:ANIME',
    _srv: srv,
    _lang: lang,
    _alist: Array.isArray(s.audioList) ? s.audioList : [lang],
    _q: q,
    url: playUrl,
    headers: hdr,
    behaviorHints: {
      notWebReady: s.type === 'mkv',
      isBingeable: true,
      ...(s.type === 'mkv' ? { filename: 'episode.mkv' } : { filename: 'reanime.m3u8' }),
      proxyHeaders: { request: hdr },
    },
    bingeGroup: 'ra|' + q + '|' + lang.toLowerCase() + '|' + srv.toLowerCase(),
  };
  if (Array.isArray(s.subtitles) && s.subtitles.length) out.subtitles = s.subtitles;
  return out;
}

function akCard(s, meta, origin, epLabel, epTitle) {
  const q = String(s.quality || '').replace(/[^0-9]/g, '') || 'Auto';
  const yTx = meta.year ? ' | ' + meta.year + ' |' : '';
  const lang = String(s.audio || 'Japanese').trim() || 'Japanese';
  const srv = String(s.server || '').trim();
  const epLine = epLabel ? ('\n \u23e3 ' + epLabel + (epTitle ? ' \u2022 ' + epTitle : '')) : '';
  const detail = [lang, s.note].filter(Boolean).join(' \u00b7 ') + (srv ? (' \u2022 ' + srv) : '');
  const txt = '\u29c9 ' + (meta.title || 'Anikoto') + yTx + epLine + '\n \u2318 Anikoto \u2317 ' + detail;
  const hdr = (s.headers && typeof s.headers === 'object')
    ? Object.assign({}, s.headers)
    : { 'User-Agent': AK ? AK.USER_AGENT : ATL.UA, Referer: 'https://megaplay.buzz/', Origin: 'https://megaplay.buzz' };
  let playUrl = String(s.url);
  let proxiedMaster = false;
  if (/(?:ncdn\.imgnex\.top|fetch\d*\.nexabloom\.top)\//i.test(playUrl)) {
    playUrl = origin + '/t/' + encTok({ u: playUrl, r: hdr.Referer || 'https://megaplay.buzz/', a: hdr['User-Agent'] || ATL.UA }) + '/master.m3u8';
    proxiedMaster = true;
  }
  const out = {
    name: '\u25a5 ' + q + ' \u25a5',
    title: txt,
    description: txt,
    _addon: 'Anikoto',
    _srv: srv,
    _lang: lang,
    _alist: Array.isArray(s.audioList) ? s.audioList : [lang],
    _q: q,
    url: playUrl,
    headers: hdr,
    behaviorHints: {
      notWebReady: !proxiedMaster,
      isBingeable: true,
      ...(proxiedMaster ? { filename: 'anikoto.m3u8' } : { proxyHeaders: { request: hdr } }),
    },
    bingeGroup: 'ak|' + q + '|' + lang.toLowerCase() + '|' + srv.toLowerCase(),
  };
  const wrappedSubs = wrapProxySubtitles(s.subtitles, origin);
  if (wrappedSubs.length) out.subtitles = wrappedSubs;
  return out;
}

function toCard(x, meta, origin, epLabel, epTitle) {
  if (x._source === 'cj') return x;
  if (x._source === 'vn') return vnCard(x, meta, origin, epLabel, epTitle);
  if (x._source === 'ap') return apCard(x, meta, origin, epLabel, epTitle);
  if (x._source === 'ra') return raCard(x, meta, origin, epLabel, epTitle);
  if (x._source === 'ak') return akCard(x, meta, origin, epLabel, epTitle);
  return card(x, meta, origin, epLabel, epTitle);
}

/* ── প্লেলিস্ট-রিরাইট: প্রতিটি URI → /t/ (referer+প্রক্সি সব হপে) ──────── */
function rewritePlaylist(txt, base, origin, ref, ua) {
  const toRelay = (u, suffix = '') => {
    let abs;
    try { abs = new URL(u, base).toString(); } catch (e) { return u; }
    if (!/^https?:/i.test(abs)) return u;
    return origin + '/t/' + encTok({ u: abs, r: ref, a: ua }) + suffix;
  };
  if (/^\s*#EXTM3U/i.test(txt)) {
    let nextIsPlaylist = false;
    return txt.split('\n').map(line => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        nextIsPlaylist = /^#EXT-X-STREAM-INF:/i.test(t);
        const isMedia = /^#EXT-X-MEDIA:/i.test(t);
        return line.replace(/URI="([^"]+)"/gi, (m, p1) => 'URI="' + toRelay(p1, isMedia ? '/playlist.m3u8' : '') + '"');
      }
      const suffix = nextIsPlaylist ? '/playlist.m3u8' : '';
      nextIsPlaylist = false;
      return toRelay(t, suffix);
    }).join('\n');
  }
  if (/<MPD|<\?xml/i.test(txt)) {
    let out = txt.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (m, p1) => '<BaseURL>' + toRelay(p1.trim()) + '</BaseURL>');
    out = out.replace(/(media|initialization)="([^"]+)"/gi, (m, k, p1) => k + '="' + toRelay(p1) + '"');
    return out.replace(/(xlink:href)="([^"]+)"/gi, (m, k, p1) => k + '="' + toRelay(p1) + '"');
  }
  return txt;
}

/* ★★ v3.3: মাস্টার-প্লেলিস্ট থেকে **শুধু বাছা ভ্যারিয়েন্ট** রাখি, কিন্তু #EXT-X-MEDIA
   (AUDIO/SUBTITLES) লাইনগুলো **অটুট** রাখি ⇒ প্লেয়ার ঠিক ওই কোয়ালিটি চালাবে,
   অডিও-ট্র্যাকের রেফারেন্স ভাঙবে না, আর অটো-কোয়ালিটি-স্যুইচও হবে না।
   (আগে পুরো মাস্টার দিলে প্লেয়ারে কোয়ালিটি-মেনুই আসত না — ইউজারের রিপোর্ট।) */
function lockVariant(txt, pick) {
  const lines = String(txt).split('\n');
  const blocks = [];
  /* প্রতি STREAM-INF + তার পরের URI-লাইন একসাথে ধরি */
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    if (!/^#EXT-X-STREAM-INF/i.test(L.trim())) continue;
    let j = i + 1, uri = '', uriIdx = -1;
    while (j < lines.length) {
      const t2 = lines[j].trim();
      if (!t2) { j++; continue; }
      if (t2[0] === '#') { j++; continue; }
      uri = t2; uriIdx = j; break;
    }
    blocks.push({ inf: L, infIdx: i, uri, uriIdx });
  }
  if (!blocks.length) return txt;
  const norm = v => String(v || '').toLowerCase();
  let pickB = blocks.find(b => norm((b.inf.match(/STABLE-VARIANT-ID="([^"]+)"/i) || [])[1]) === norm(pick));
  if (!pickB) {
    const want = Number(String(pick).replace(/[^0-9]/g, '')) || 0;
    let best = null;
    for (const b of blocks) {
      const w = Number((b.inf.match(/RESOLUTION=(\d+)x/i) || [])[1] || 0);
      const d = Math.abs((w || 0) - (want >= 1000 ? want : Math.round(want * 16 / 9)));
      if (!best || d < best.d) best = { b, d };
    }
    pickB = best ? best.b : blocks[0];
  }
  /* ★ v3.4 বাগ-ফিক্স: STREAM-INF বাদ দেওয়ার সময় তার **URI লাইনটাও** বাদ দিতে হবে,
     নাহলে ওই এগিয়ে-থাকা URI-গুলোই প্লেয়ার আগে পড়ে (সব কার্ড ১০৮০p হয়ে যেত)। */
  const drop = new Set();
  for (const b of blocks) { drop.add(b.infIdx); if (b.uriIdx >= 0) drop.add(b.uriIdx); }
  const out = [];
  lines.forEach((L, i) => { if (!drop.has(i)) out.push(L); });
  return out.join('\n').trimEnd() + '\n' + pickB.inf + '\n' + pickB.uri + '\n';
}

/* ── রিলে: **প্রথমে পুল**, তারপর ডাইরেক্ট ───────────────────────────── */
/* v3.5.1: Play4u-র `/range/….html` আসলে মাস্টার-প্লেলিস্ট (কিছু নোডে html/gzip মোড়কে) */
function plInsideHtml(txt) {
  const t0 = String(txt || '');
  if (t0.indexOf('#EXTM3U') >= 0) return t0.slice(t0.indexOf('#EXTM3U'));
  try { const d = Buffer.from(t0, 'base64').toString('utf8'); if (d.indexOf('#EXTM3U') >= 0) return d.slice(d.indexOf('#EXTM3U')); } catch (e) { }
  try { const d2 = decodeURIComponent(t0); if (d2.indexOf('#EXTM3U') >= 0) return d2.slice(d2.indexOf('#EXTM3U')); } catch (e) { }
  return '';
}
async function relay(req, res, tok, sub) {
  const t = decTok(tok);
  if (!t) { res.writeHead(400); return res.end('bad-token'); }
  let target = String(t.u || '');

  /* চেইনড-টোকেন হলে ভেতরের আসল url-এ নামি */
  try {
    for (let g = 0; g < 4; g++) {
      const m = target.match(/^https?:\/\/[^/]+\/t\/([A-Za-z0-9_\-.]+)/);
      if (!m) break;
      const inner = decTok(m[1]);
      if (!inner || !inner.u) break;
      target = inner.u;
      if (!t.r && inner.r) t.r = inner.r;
    }
  } catch (e) { }

  const rawQs = (req.url || '').includes('?') ? req.url.split('?').slice(1).join('?') : '';
  const cleanQs = rawQs.replace(/(^|&)cb=[^&]*/g, '').replace(/^&+|&+$/g, '');
  if (sub && !/^(?:(?:x|master|playlist)\.m3u8|v\.mp4)$/i.test(sub)) { try { target = new URL(sub, target).toString(); } catch (e) { } }
  else if (cleanQs && !new URL(target).search) { try { const u2 = new URL(target); u2.search = '?' + cleanQs; target = u2.toString(); } catch (e) { } }

  /* ★ v3.3: মাস্টার + pick থাকলে ⇒ মাস্টারই টানি, পরে lockVariant() দিয়ে ছাঁটি (অডিও অটুট) */
  const HD = {
    'user-agent': t.a || ATL.UA,
    referer: t.r || ATL.REF,
    accept: '*/*',
    ...(req.headers.range ? { range: req.headers.range } : {}),
  };
  if (t.o) HD.origin = t.o;
  else if (!t.s || t.s === 'p4u') HD.origin = 'https://play4u.org';
  let st = 0, ct = 'application/octet-stream', body = Buffer.alloc(0);
  const host = (() => { try { return new URL(target).host; } catch (e) { return ''; } })();
  if (!BLACK[host] && Object.keys(BLACK).length > 200) {
    const oldest = Object.keys(BLACK)[0];
    if (oldest) delete BLACK[oldest];
  }
  const avoid = BLACK[host] || (BLACK[host] = new Set());
  if (avoid.size > 200) avoid.clear();

  /* ★ v3.0: **প্লেলিস্ট** হলে ছোট ⇒ পুল রেস (৩ নোড প্যারালাল, প্রথম বৈধ) ❘
     **সেগমেন্ট** হলে স্ট্রিমিং পাস-থ্রু (মেমরিতে জমা নয় ⇒ বাফারিং দেরি নেই)। */
  let parsedTarget;
  try { parsedTarget = new URL(target); } catch (e) { res.writeHead(400); return res.end('bad-target'); }
  const isSeg = !/\/range\/[^/]+\.(html?|js|css|json|png|jpg)$/i.test(parsedTarget.pathname)
    && !/m3u8|playlist|\.m3u\b/i.test(target);
  const poolReady = !!(POOL && POOL.stats().ok > 0);

  if (!poolReady) {          /* প্রক্সি নেই ⇒ ডাইরেক্ট (ইউজারের অনুমোদিত ব্যতিক্রম) */
    return passthruDirect(req, res, target, HD, t);
  }

  if (!isSeg) {
    /* ★★ v3.2: প্লেলিস্ট **একবারে সম্পূর্ণ** নামাই (২ চেষ্টা, verified নোড, ৬সে সীমা)।
       আগে স্ট্রিমিং-rewrite-এ প্রক্সি মাঝপথে মরে গেলে প্লেলিস্ট **কাটা** যেত
       ⇒ প্লেয়ার "মাঝখানে source error" দিত। কাটা প্লেলিস্টের চেয়ে একবারে লেখা নিরাপদ। */
    const tried = new Set();
    let gotPl = null;
    for (let a = 0; a < 2 && !gotPl; a++) {
      try {
        /* ★ দ্রুত: প্রক্সি ৩৫০ms-এ না এলে ডাইরেক্টও দৌড়ে; মোট সীমা ৩সে */
        const pr = await Promise.race([
          POOL.praise(target, { ms: 3500, ua: HD['user-agent'], headers: HD, avoid, hedge: 350, verifiedOnly: true }),
          new Promise(r => setTimeout(() => r(null), 3000)),
        ]);
        if (pr && pr.status === 200 && pr.body && pr.body.length) gotPl = pr;
        else if (pr && pr.via && pr.via !== 'direct') avoid.add(pr.via);
      } catch (e) { }
    }
    if (gotPl) {
      /* v3.5.1: HTML-মোড়কে আসা মাস্টার-প্লেলিস্ট খুলে নিই, নাহলে লকও হয় না */
      const txt = plInsideHtml(gotPl.body.toString('utf8')) || gotPl.body.toString('utf8');
      if (/^\s*(#EXTM3U|<\?xml|<MPD)/i.test(txt)) {
        let t2 = txt;
        if (t.p) { t2 = lockVariant(t2, t.p); DIAG.locked = (DIAG.locked || 0) + 1; }
        const rw = rewritePlaylist(t2, target, originOf(req), t.r || ATL.REF, t.a || ATL.UA);
        const b2 = Buffer.from(rw, 'utf8');
        const dash = /<MPD|<\?xml/i.test(txt);
        if (gotPl.via === 'direct') DIAG.viaDirect++; else DIAG.viaProxy++;
        DIAG.relay++;
        res.writeHead(200, {
          'content-type': dash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
          'content-length': b2.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store',
        });
        return res.end(b2);
      }
    }
    let got = null;
    /* ★ মোট সীমা ৪সে — তারপর সোজা ডাইরেক্ট */
    const cap = new Promise(r => setTimeout(() => r(null), 4000));
    for (let a = 0; a < 2 && !got; a++) {
      try {
        const pr = await Promise.race([
          POOL.praise(target, { ms: 3500, ua: HD['user-agent'], headers: HD, avoid, hedge: 1200 }),
          cap,
        ]);
        if (pr === null) break;
        if (pr.status === 200 && pr.body && pr.body.length) got = pr;
        else if (pr.via && pr.via !== 'direct') avoid.add(pr.via);
      } catch (e) { }
    }
    if (!got) {
      try {
        const r = await fetch(target, { headers: HD, redirect: 'follow', signal: AbortSignal.timeout(20000) });
        got = { status: r.status, body: Buffer.from(await r.arrayBuffer()), via: 'direct' };
        ct = r.headers.get('content-type') || ct; DIAG.viaDirect++;
      } catch (e) { DIAG.relayFail++; res.writeHead(502, { 'access-control-allow-origin': '*' }); return res.end('relay-fail'); }
    } else if (got.via === 'direct') DIAG.viaDirect++;
    else DIAG.viaProxy++;
    body = got.body; st = got.status;
    const sniff0 = body.slice(0, 300).toString('utf8');
    if (/^\s*[A-Z_]{4,}\s*=/m.test(sniff0) && !/^\s*(#EXTM3U|<\?xml|<MPD)/i.test(sniff0)) { DIAG.junk++; res.writeHead(502, { 'access-control-allow-origin': '*' }); return res.end('junk'); }
  } else {
    const tried = new Set();
    const segAvoid = new Set(); /* প্রতি-রিকোয়েস্ট avoid: গ্লোবাল পুল খালি করে না */
    const isHead = String(req.method || 'GET').toUpperCase() === 'HEAD';
    const segHD = isHead && !HD.range ? Object.assign({}, HD, { range: 'bytes=0-0' }) : HD;
    /* ১) ডাইরেক্ট-ফার্স্ট (দ্রুততম ও প্রক্সি-ব্যান্ডউইথ বাঁচায়) */
    try { if (await tryDirectSegment(req, res, target, segHD, 3500, isHead)) { DIAG.viaDirect++; return; } } catch (e) { }
    /* ২) ডাইরেক্ট ব্যর্থ হলে সমান্তরাল প্রক্সি-রেস ফলব্যাক */
    for (let a = 0; a < 2; a++) {
      if (req.destroyed || res.writableEnded) return;
      const ok = await raceStreamSegment(req, res, target, segHD, segAvoid, tried, false, isHead);
      if (ok) { DIAG.viaProxy++; return; }
    }
    DIAG.viaDirect++;
    return passthruDirect(req, res, target, segHD, t);
  }

  /* প্লেলিস্ট হলে ভেতরের URI-ও রিলে-পথে */
  const sniff = body.slice(0, 300).toString('utf8');
  const looksPl = /^(\s*#EXTM3U|\s*<\?xml|\s*<MPD)/i.test(sniff);
  if (looksPl && body.length < 4 * 1024 * 1024) {
    body = Buffer.from(rewritePlaylist(body.toString('utf8'), target, originOf(req), t.r || ATL.REF, t.a || ATL.UA), 'utf8');
    ct = /<MPD|<\?xml/i.test(sniff) ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
  }
  DIAG.relay++;
  res.writeHead(st || 200, {
    'content-type': ct,
    'content-length': body.length,
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/* ── সরাসরি পাস-থ্রু (শেষ উপায়) ───────────────────────────────────── */
async function passthruDirect(req, res, target, HD, t) {
  const ac = new AbortController();
  const hdrTimer = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch(target, { headers: HD, redirect: 'follow', signal: ac.signal });
    clearTimeout(hdrTimer);
    const ct = r.headers.get('content-type') || 'application/octet-stream';
    /* ★★ v3.5.2: **সেগমেন্ট আর মেমরিতে জমা নয়** — আগে `arrayBuffer()` পুরো ফাইল (১৫MB)
       নামানো পর্যন্ত অপেক্ষা করত ⇒ প্লে-স্টার্ট ৭-১৩সে, আর BeamUp গেটওয়ে ১৫সে-তে **504**।
       এখন: প্লেলিস্ট হলে বাফার (লক/রিরাইট দরকার), নাহলে সরাসরি স্ট্রিম — Range/২০৬ অক্ষত। */
    const _looksPl = /mpegurl|dash\+xml/i.test(ct)
      || /m3u8|playlist|\.m3u\b|\.html?($|\?)/i.test(String(target));
    if (!_looksPl && r.body) {
      if (HD.range && r.status === 200) {
        try { if (r.body.cancel) await r.body.cancel(); } catch (e) { }
        DIAG.relayFail++;
        res.writeHead(502, { 'access-control-allow-origin': '*' });
        return res.end('range-ignored');
      }
      if (r.status >= 400) {
        try { if (r.body.cancel) await r.body.cancel(); } catch (e) { }
        DIAG.relayFail++;
        res.writeHead(502, { 'access-control-allow-origin': '*' });
        return res.end('upstream-' + r.status);
      }
      const H = { 'content-type': ct, 'access-control-allow-origin': '*', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'x-accel-buffering': 'no' };
      for (const k of ['content-length', 'content-range', 'last-modified', 'etag']) {
        const v = r.headers.get(k); if (v) H[k] = v;
      }
      res.writeHead(r.status, H);
      const { Readable } = require('stream');
      const src = Readable.fromWeb(r.body);
      src.on('error', () => { try { res.end(); } catch (e) { } });
      res.once('close', () => { ac.abort(); if (!res.writableEnded) try { src.destroy(); } catch (e) { } });
      DIAG.streamed = (DIAG.streamed || 0) + 1;
      return src.pipe(res);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    /* v3.5.1: মাস্টার-প্লেলিস্ট `.html` ফাইলেও আসে — খুলে lockdown+rewrite করি */
    const rawTxt = (/^\s*(#EXTM3U|<\?xml|<MPD)/i.test(buf.slice(0, 200).toString('utf8')))
      ? buf.toString('utf8') : (t.p ? plInsideHtml(buf.toString('utf8')) : '');
    if (rawTxt) {
      let lk = rawTxt;
      if (t.p) { lk = lockVariant(rawTxt, t.p); DIAG.locked = (DIAG.locked || 0) + 1; }
      const rw = rewritePlaylist(lk, target, originOf(req), t.r || ATL.REF, t.a || ATL.UA);
      const b2 = Buffer.from(rw, 'utf8');
      res.writeHead(200, { 'content-type': /<MPD|<\?xml/i.test(rw) ? 'application/dash+xml' : 'application/vnd.apple.mpegurl', 'content-length': b2.length, 'access-control-allow-origin': '*' });
      return res.end(b2);
    }
    res.writeHead(r.status, { 'content-type': ct, 'content-length': buf.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(buf);
  } catch (e) { clearTimeout(hdrTimer); DIAG.relayFail++; res.writeHead(502, { 'access-control-allow-origin': '*' }); return res.end('relay-fail'); }
}


/* v3.5.6: **সেগমেন্টে আগে ডাইরেক্ট** — মাপা: প্রক্সি-নোড ~৯৭KB/s ও হেডার দিয়ে ঝুলে থাকে
   (৩×২সে + ফলব্যাক = ১২সে ⇒ BeamUp গেটওয়ে **504**), অথচ সીધা CDN ০.৩-০.৫সে/৫০০KB/s।
   Range/২০৬ অক্ষত পাস করি; ৪সে-এ হেডার না এলে false ফিরিয়ে প্রক্সি-পথে যেতে দিই। */
function tryDirectSegment(req, res, target, HD, ms, isHead) {
  const ac = new AbortController();
  const hdrTimer = setTimeout(() => ac.abort(), ms || 8000);
  return fetch(target, { headers: HD, redirect: 'follow', signal: ac.signal })
    .then(async r => {
      clearTimeout(hdrTimer);
      const ct = r.headers.get('content-type') || '';
      if (!r.body || r.status >= 400 || /text\/html/i.test(ct) || (HD.range && r.status === 200)) {
        try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) { }
        return false;
      }
      if (isHead) {
        try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) { }
        const cr = r.headers.get('content-range') || '';
        const tm = /\/\s*(\d+)/.exec(cr);
        const H = {
          'content-type': ct || 'video/mp4',
          'access-control-allow-origin': '*', 'cache-control': 'no-store',
          'accept-ranges': 'bytes', 'x-accel-buffering': 'no',
        };
        if (tm && !req.headers.range) {
          H['content-length'] = tm[1];
          res.writeHead(200, H);
        } else {
          if (r.headers.get('content-length')) H['content-length'] = r.headers.get('content-length');
          if (cr) H['content-range'] = cr;
          res.writeHead(r.status, H);
        }
        res.end();
        return true;
      }
      const H = { 'content-type': ct || 'video/mp4',
        'access-control-allow-origin': '*', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'x-accel-buffering': 'no' };
      for (const k of ['content-length', 'content-range']) { const v = r.headers.get(k); if (v) H[k] = v; }
      res.writeHead(r.status, H);
      const { Readable } = require('stream');
      const src = Readable.fromWeb(r.body);
      src.on('error', () => { try { res.end(); } catch (e) { } });
      res.once('close', () => { ac.abort(); if (!res.writableEnded) try { src.destroy(); } catch (e) { } });
      src.pipe(res);
      return true;
    })
    .catch(() => { clearTimeout(hdrTimer); return false; });
}

/* ── সেগমেন্ট স্ট্রিমিং (সমান্তরাল প্রক্সি-রেস: যে নোড আগে ≥8KB বৈধ ডেটা দেয় সেই জেতে) ── */
const NM_GOOD = new Map(); /* px -> timestamp of last successful NetMirror stream */
function setNmGood(px) {
  if (NM_GOOD.size >= 300 && !NM_GOOD.has(px)) NM_GOOD.delete(NM_GOOD.keys().next().value);
  NM_GOOD.set(px, Date.now());
}
function raceStreamSegment(req, res, target, HD, avoid, tried, preferNm, isHead) {
  let pool = POOL.okNodes(true).filter(n => !avoid.has(n.px) && !tried.has(n.px));
  if (pool.length < 4) {
    const extra = POOL.okNodes(false).filter(n => !avoid.has(n.px) && !tried.has(n.px) && !pool.includes(n));
    pool = pool.concat(extra);
  }
  if (preferNm && NM_GOOD.size) {
    pool = pool.slice().sort((a, b) => (NM_GOOD.get(b.px) || 0) - (NM_GOOD.get(a.px) || 0));
  }
  const batchSize = preferNm ? 8 : 4;
  const batch = pool.slice(0, batchSize);
  if (!batch.length) return Promise.resolve(false);
  for (const n of batch) tried.add(n.px);

  return new Promise(resolve => {
    let settled = false, winner = -1, pending = batch.length, graceTimer = null;
    const states = batch.map(() => ({ hd: '', hst: 200, bad: false, ended: false, bytes: 0, bufs: [] }));
    const handles = new Array(batch.length).fill(null);

    const abortOthers = (keepIdx) => {
      for (let j = 0; j < handles.length; j++) {
        if (j !== keepIdx) {
          states[j].bufs = null;
          if (handles[j]) { try { handles[j].abort(); } catch (e) { } handles[j] = null; }
        }
      }
    };
    const onClientClose = () => { if (!res.writableEnded) abortOthers(-1); finish(winner >= 0); };
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(waveTimer);
      clearTimeout(graceTimer);
      res.removeListener('close', onClientClose);
      resolve(ok);
    };
    res.once('close', onClientClose);

    const commitWinner = (idx) => {
      if (winner >= 0 || settled) return;
      const st = states[idx], n = batch[idx];
      winner = idx;
      clearTimeout(waveTimer);
      clearTimeout(graceTimer);
      abortOthers(idx);
      n.served = (n.served || 0) + 1;
      const H = {
        'content-type': ((/content-type:\s*([^\r\n]+)/i.exec(st.hd) || [])[1] || 'video/mp4').trim(),
        'access-control-allow-origin': '*', 'cache-control': 'no-store',
        'accept-ranges': 'bytes', 'x-accel-buffering': 'no',
      };
      const cl = /content-length:\s*([^\r\n]+)/i.exec(st.hd), cr = /content-range:\s*([^\r\n]+)/i.exec(st.hd);
      if (cl) H['content-length'] = String(cl[1]).trim();
      if (cr) H['content-range'] = String(cr[1]).trim();
      res.writeHead(st.hst, H);
      if (st.bufs && st.bufs.length) {
        const init = Buffer.concat(st.bufs);
        st.bufs = null;
        try { if (!res.writableEnded) res.write(init); } catch (e) { }
      }
      if (preferNm && st.bytes >= 8192) setNmGood(n.px);
      if (st.ended) {
        if (preferNm && st.bytes > 0) setNmGood(n.px);
        try { res.end(); } catch (e) { }
        finish(true);
      }
    };

    const waveTimer = setTimeout(() => {
      if (winner >= 0) return;
      let best = -1;
      for (let i = 0; i < states.length; i++) {
        if (!states[i].bad && states[i].bytes > 0 && (best < 0 || states[i].bytes > states[best].bytes)) best = i;
      }
      if (best >= 0) return commitWinner(best);
      abortOthers(-1);
      for (const n of batch) avoid.add(n.px);
      finish(false);
    }, preferNm ? 4500 : 4500);

    batch.forEach((n, idx) => {
      const st = states[idx];
      const markFail = (coolMs) => {
        if (st.bad) return;
        st.bad = true;
        st.bufs = null;
        if (handles[idx]) { try { handles[idx].abort(); } catch (e) { } handles[idx] = null; }
        if (coolMs) {
          n.fails = (n.fails || 0) + 1;
          if (n.fails >= 2 || coolMs >= 90000) n.cool = Date.now() + coolMs;
        }
        if (preferNm && st.bytes < 8192) NM_GOOD.delete(n.px);
        avoid.add(n.px);
        pending--;
        if (winner === idx) { try { res.end(); } catch (e) { } finish(true); }
        else if (winner < 0 && pending <= 0) finish(false);
      };

      handles[idx] = POOL.pstream(n.px, target, { headMs: 8000, idleMs: 20000, ua: HD['user-agent'], headers: HD },
        (status, headTxt) => {
          if (winner >= 0 && winner !== idx) { st.bad = true; if (handles[idx]) handles[idx].abort(); return; }
          st.hd = headTxt || ''; st.hst = status || 200;
          const ct = ((/content-type:\s*([^\r\n]+)/i.exec(st.hd) || [])[1] || '').trim();
          if (st.hst >= 400 || /text\/html/i.test(ct) || (HD.range && st.hst === 200)) {
            return markFail(120000);
          }
          if (isHead && winner < 0) {
            winner = idx;
            clearTimeout(waveTimer);
            clearTimeout(graceTimer);
            abortOthers(idx);
            const cr = (/content-range:\s*([^\r\n]+)/i.exec(st.hd) || [])[1] || '';
            const cl = (/content-length:\s*([^\r\n]+)/i.exec(st.hd) || [])[1] || '';
            const tm = /\/\s*(\d+)/.exec(cr);
            const H = {
              'content-type': ct || 'video/mp4',
              'access-control-allow-origin': '*', 'cache-control': 'no-store',
              'accept-ranges': 'bytes', 'x-accel-buffering': 'no',
            };
            if (tm && !req.headers.range) {
              H['content-length'] = tm[1];
              res.writeHead(200, H);
            } else {
              if (cl) H['content-length'] = String(cl).trim();
              if (cr) H['content-range'] = String(cr).trim();
              res.writeHead(st.hst, H);
            }
            try { res.end(); } catch (e) { }
            if (handles[idx]) { try { handles[idx].abort(); } catch (e) { } handles[idx] = null; }
            finish(true);
          }
        },
        d => {
          if (st.bad || isHead) return;
          if (winner >= 0 && winner !== idx) { st.bad = true; st.bufs = null; if (handles[idx]) handles[idx].abort(); return; }
          st.bytes += d.length;
          if (winner === idx) {
            if (preferNm && st.bytes >= 16384 && !NM_GOOD.has(n.px)) setNmGood(n.px);
            try { if (!res.writableEnded) res.write(d); } catch (e) { }
            return;
          }
          st.bufs.push(d);
          if (st.bytes >= 8192) return commitWinner(idx);
          if (!graceTimer) {
            graceTimer = setTimeout(() => {
              if (winner >= 0 || settled) return;
              let best = -1;
              for (let i = 0; i < states.length; i++) {
                if (!states[i].bad && states[i].bytes > 0 && (best < 0 || states[i].bytes > states[best].bytes)) best = i;
              }
              if (best >= 0) commitWinner(best);
            }, 1200);
          }
        },
        () => {
          st.ended = true;
          if (winner === idx) {
            if (preferNm && st.bytes > 0) setNmGood(n.px);
            try { res.end(); } catch (e) { }
            finish(true);
          } else if (winner < 0 && !st.bad && st.bytes > 0) {
            commitWinner(idx);
          } else if (!st.bad) markFail(0);
        },
        err => markFail(err && /status-|range-ignored|proxy-refused/.test(err.message) ? 90000 : 0)
      );
    });
  });
}

/* ★ v3.0.4: **স্ট্রিমিং প্লেলিস্ট রিলে** — ৭৯০KB/হাজারো-সেগমেন্টের প্লেলিস্ট পুরো নামিয়ে
   rewrite করতে ১০–৩০সে লাগছিল (মাপা) ⇒ এখন লাইন-ধরে-ধরে rewrite করে সাথে সাথে পাঠাই। */
function tryStreamPlaylist(req, res, target, HD, avoid, tried) {
  const nodes = POOL.okNodes().filter(n => !avoid.has(n.px) && !tried.has(n.px)).slice(0, 3);
  if (!nodes.length) return Promise.resolve(false);
  const n = nodes[0]; tried.add(n.px);
  const origin = originOf(req);
  return new Promise(resolve => {
    let started = false, rest = '';
    const rew = line => rewritePlaylist(line, target, origin, HD.referer, HD['user-agent']);
    POOL.pstream(n.px, target, { ms: 30000, ua: HD['user-agent'], headers: HD },
      (status, headTxt) => {
        const ct = (/content-type:\s*([^\r\n]+)/i.exec(headTxt || '') || [])[1] || '';
        DIAG.ctSample = String(ct).trim().slice(0, 40);
        started = true;
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
      },
      d => {
        rest += d.toString('utf8');
        const parts = rest.split('\n');
        rest = parts.pop() || '';
        if (parts.length) { try { res.write(rew(parts.join('\n') + '\n')); } catch (e) { } }
      },
      () => {
        if (!started) { n.fails = (n.fails || 0) + 1; avoid.add(n.px); return resolve(false); }
        try { if (rest) res.write(rew(rest)); res.end(); } catch (e) { }
        resolve(true);
      },
      e => {
        if (!started) { n.fails = (n.fails || 0) + 1; if ((n.fails || 0) >= 2) n.cool = Date.now() + 60000; avoid.add(n.px); return resolve(false); }
        try { res.end(); } catch (e2) { }
        resolve(true);
      });
  });
}

/* ── স্ট্রিম-তালিকা (ক্যাশ + ইনফ্লাইট ডিডুপ + শেয়ার্ড মেটাডেটা) ─────────────────── */
const CACHE = new Map();
const INFLIGHT_STREAMS = new Map();
const TTL_OK = 60000;
const TTL_PARTIAL = 8000;
const TTL_EMPTY = 12000;
function withLimit(p, ms, fallback) {
  return Promise.race([
    Promise.resolve(p).catch(er => fallback(er)),
    new Promise(r => setTimeout(() => r(fallback(new Error('deadline'))), ms)),
  ]);
}
async function resolveWithRetry(mod, arg, deadline, tag) {
  const runOnce = () => {
    const rem = Math.max(1500, deadline - Date.now() - 100);
    return withLimit(
      mod.resolve(Object.assign({}, arg, { deadlineMs: Date.now() + rem })),
      rem,
      (er) => ({ streams: [], note: tag + ':' + ((er && er.message) || er), _err: true })
    );
  };
  let res = await runOnce();
  const noteStr = String((res && res.note) || '');
  const cleanEmpty = /^(?:not-anime|no-match|no-search|no-servers|no-ep|no-embeds)$/i.test(noteStr.trim());
  const hasErr = res && !cleanEmpty && (res._err || (/err|timeout|http_5|failed|empty/i.test(noteStr) && (!res.streams || !res.streams.length)));
  if (hasErr && deadline - Date.now() >= 2500) {
    res = await runOnce();
  }
  return res;
}

async function streamsFor(type, id, s, e, tmoMs = 0, reqOrigin = DEFAULT_PUBLIC) {
  const effectiveTmo = Math.min(7200, tmoMs >= 2000 ? tmoMs : 6400);
  const cjOrigin = String(reqOrigin || DEFAULT_PUBLIC).replace(/\/+$/, '');
  const key = type + ':' + id + ':' + (s || 0) + ':' + (e || 0) + ':' + effectiveTmo + ':' + cjOrigin;
  const hit = CACHE.get(key);
  const hitTtl = hit && hit.res && hit.res.streams && hit.res.streams.length
    ? (hit.res._partial ? TTL_PARTIAL : TTL_OK)
    : TTL_EMPTY;
  if (hit && Date.now() - hit.at < hitTtl) {
    return hit.res;
  }
  const existing = INFLIGHT_STREAMS.get(key);
  if (existing) return existing;

  const job = (async () => {
    const t0 = Date.now();
    const deadline = t0 + effectiveTmo;
    const reqType = type === 'series' ? 'tv' : 'movie';
    const metaRawId = reqType === 'tv' ? `${id}:${s || 1}:${e || 1}` : id;
    const metaBudget = Math.min(2000, Math.max(1200, effectiveTmo - 4200));
    const cjP = (CINEJOY && CINEJOY.started)
      ? withLimit(
          CINEJOY.streams({
            type: reqType,
            id,
            season: s,
            episode: e,
            origin: cjOrigin,
            config: { cjsrv: process.env.CJ_POLARIS === '1' ? [] : ['Polaris'] },
          }),
          Math.max(3000, deadline - Date.now() - 180),
          () => []
        )
      : Promise.resolve([]);
    const meta = TMDB
      ? await withLimit(TMDB.resolveMeta(type, metaRawId), metaBudget, () => null)
      : null;
    const srcLimit = Math.max(3000, deadline - Date.now() - 180);
    const srcDeadline = Date.now() + srcLimit;
    const arg = { id, type: reqType, season: s, episode: e, meta, deadlineMs: srcDeadline - 80 };
    const [p4uRes, vnRes, apRes, raRes, akRes, cjCards] = await Promise.all([
      resolveWithRetry(ATL, arg, srcDeadline, 'p4u'),
      VN
        ? resolveWithRetry(VN, arg, srcDeadline, 'vn')
        : Promise.resolve({ streams: [], note: 'vn-off' }),
      AP
        ? resolveWithRetry(AP, arg, srcDeadline, 'ap')
        : Promise.resolve({ streams: [], note: 'ap-off' }),
      RA
        ? resolveWithRetry(RA, arg, srcDeadline, 'ra')
        : Promise.resolve({ streams: [], note: 'ra-off' }),
      AK
        ? resolveWithRetry(AK, arg, srcDeadline, 'ak')
        : Promise.resolve({ streams: [], note: 'ak-off' }),
      cjP,
    ]);
    const p4uStreams = (p4uRes && Array.isArray(p4uRes.streams) ? p4uRes.streams : []).map(x => Object.assign({ _source: 'p4u' }, x));
    const vnStreams = (vnRes && Array.isArray(vnRes.streams) ? vnRes.streams : []).map(x => Object.assign({ _source: 'vn' }, x));
    const apStreams = (apRes && Array.isArray(apRes.streams) ? apRes.streams : []).map(x => Object.assign({ _source: 'ap' }, x));
    const raStreams = (raRes && Array.isArray(raRes.streams) ? raRes.streams : []).map(x => Object.assign({ _source: 'ra' }, x));
    const akStreams = (akRes && Array.isArray(akRes.streams) ? akRes.streams : []).map(x => Object.assign({ _source: 'ak' }, x));
    const cjStreams = (Array.isArray(cjCards) ? cjCards : []).map(x => Object.assign({ _source: 'cj', _nxSrc: 'cj', _addon: 'CineJoy' }, x));
    let epTitle = (p4uRes && p4uRes.epTitle) || (apRes && apRes.epTitle) || (raRes && raRes.epTitle) || (akRes && akRes.epTitle) || (meta && meta.epTitle) || '';
    if (!epTitle && meta && meta._epP) {
      const remEp = Math.min(180, Math.max(0, deadline - Date.now() - 80));
      if (remEp > 30) {
        const epLate = await withLimit(meta._epP, remEp, () => null);
        if (epLate && epLate.title) epTitle = epLate.title;
      }
    }
    const r = {
      streams: [...p4uStreams, ...vnStreams, ...apStreams, ...raStreams, ...akStreams, ...cjStreams],
      title: (meta && meta.title) || (p4uRes && p4uRes.title) || (vnRes && vnRes.title) || (apRes && apRes.title) || (raRes && raRes.title) || (akRes && akRes.title) || '',
      year: String((meta && meta.year) || (p4uRes && p4uRes.year) || (vnRes && vnRes.year) || (apRes && apRes.year) || (raRes && raRes.year) || (akRes && akRes.year) || ''),
      originalLanguage: (meta && meta.originalLanguage) || '',
      epTitle,
      via: 'p4u=' + p4uStreams.length + ',vn=' + vnStreams.length + ',ap=' + apStreams.length + ',ra=' + raStreams.length + ',ak=' + akStreams.length + ',cj=' + cjStreams.length,
      note: [p4uRes && p4uRes.note, vnRes && vnRes.note, apRes && apRes.note, raRes && raRes.note, akRes && akRes.note].filter(Boolean).join(';'),
      _partial: !!(vnRes && vnRes._partial),
      ms: Date.now() - t0,
    };
    try { if (POOL && POOL.setCanary && p4uStreams[0]) POOL.setCanary(p4uStreams[0].url); } catch (e2) { }
    if (CACHE.size >= 200 && !CACHE.has(key)) CACHE.delete(CACHE.keys().next().value);
    CACHE.set(key, { at: Date.now(), res: r });
    return r;
  })().finally(() => {
    if (INFLIGHT_STREAMS.get(key) === job) INFLIGHT_STREAMS.delete(key);
  });

  INFLIGHT_STREAMS.set(key, job);
  return job;
}

async function serveRaMaster(req, res, tok) {
  if (!RA) { res.writeHead(503); return res.end('ra-disabled'); }
  const t = decTok(tok);
  if (!t || !t.u) { res.writeHead(400); return res.end('bad-token'); }
  const hit = t.k ? RA_MASTERS.get(t.k) : null;
  let manifest = (hit && Date.now() - hit.at < 600000) ? hit.manifest : '';
  if (!manifest) {
    try {
      const txt = await RA.reqText(t.u, { Accept: '*/*', Referer: 'https://flixcloud.cc/' }, 5500);
      if (txt && /#EXTM3U/i.test(txt)) {
        manifest = txt;
        cacheRaMaster(t.u, manifest);
      }
    } catch {}
  }
  if (!manifest) { res.writeHead(502); return res.end('master-fetch-failed'); }
  const out = RA.buildMasterForOrigin(manifest, t.u, t.l || 'sub', originOf(req), encTok);
  res.writeHead(200, {
    'content-type': 'application/vnd.apple.mpegurl',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  return req.method === 'HEAD' ? res.end() : res.end(out);
}

async function serveRaPlaylist(req, res, tok) {
  if (!RA) { res.writeHead(503); return res.end('ra-disabled'); }
  const t = decTok(tok);
  if (!t || !t.u) { res.writeHead(400); return res.end('bad-token'); }
  try {
    const txt = await RA.reqText(t.u, { Accept: '*/*', Referer: 'https://flixcloud.cc/' }, 6500);
    if (!txt || !/#EXTM3U/i.test(txt)) {
      res.writeHead(502);
      return res.end('playlist-fetch-failed');
    }
    const out = RA.absolutizeSubPlaylist(txt, t.u);
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    return req.method === 'HEAD' ? res.end() : res.end(out);
  } catch (e) {
    res.writeHead(502);
    return res.end('playlist-error');
  }
}

async function serveSubProxy(req, res, tok) {
  const t = decTok(tok);
  if (!t || !t.u || !/^https?:\/\//i.test(t.u)) {
    res.writeHead(400, { 'access-control-allow-origin': '*' });
    return res.end('bad-token');
  }
  try {
    const hdrs = Object.assign({ 'User-Agent': ATL.UA }, t.h && typeof t.h === 'object' ? t.h : {});
    const up = await fetch(t.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(6500) });
    if (!up.ok) {
      res.writeHead(up.status || 502, { 'access-control-allow-origin': '*' });
      return res.end('sub-upstream-' + up.status);
    }
    const body = Buffer.from(await up.arrayBuffer());
    res.writeHead(200, {
      'content-type': 'text/vtt; charset=utf-8',
      'content-length': body.length,
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(body);
  } catch (e) {
    res.writeHead(502, { 'access-control-allow-origin': '*' });
    return res.end('sub-proxy-error');
  }
}

async function serveApPlaylist(req, res, tok) {
  if (!AP) { res.writeHead(503); return res.end('ap-disabled'); }
  const t = decTok(tok);
  if (!t || !t.u || !/^https?:\/\//i.test(t.u)) { res.writeHead(400); return res.end('bad-token'); }
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    return res.end();
  }
  const ref = t.r || 'https://beta.cno.to/';
  const origin = originOf(req);
  let txt = '';
  try {
    const h2 = AP.h2Get ? await AP.h2Get(t.u, { Referer: ref }, 4500) : null;
    if (h2 && h2.status === 200 && h2.text && h2.text.includes('#EXTM3U')) txt = h2.text;
    else if (AP.curlText) {
      const ct = await AP.curlText(t.u, { Referer: ref }, 4500);
      if (ct && ct.includes('#EXTM3U')) txt = ct;
    }
  } catch {}
  if (!txt) { res.writeHead(502); return res.end('ap-playlist-failed'); }
  const isMaster = !/#EXTINF:/i.test(txt) && /#EXT-X-(?:STREAM-INF|MEDIA:|I-FRAME-STREAM-INF)/i.test(txt);
  const abs = (line) => { try { return new URL(line, t.u).href; } catch { return line; } };
  const out = txt.split('\n').map((raw) => {
    const line = raw.trim();
    if (!line) return '';
    if (line.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/gi, (m, uri) => {
        const u2 = abs(uri);
        if (isMaster && /#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)/i.test(line)) {
          return `URI="${origin}/ap/p/${encTok({ u: u2, r: ref })}.m3u8"`;
        }
        return `URI="${u2}"`;
      });
    }
    const u2 = abs(line);
    return isMaster ? `${origin}/ap/p/${encTok({ u: u2, r: ref })}.m3u8` : u2;
  }).filter(Boolean).join('\n') + '\n';
  res.writeHead(200, {
    'content-type': 'application/vnd.apple.mpegurl',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  return res.end(out);
}

async function serveVnPlaylist(req, res, tok) {
  const t = decTok(tok);
  if (!t || !t.u || !/^https?:\/\//i.test(t.u)) { res.writeHead(400); return res.end('bad-token'); }
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    return res.end();
  }
  const hdrs = Object.assign({ 'User-Agent': VN ? VN.USER_AGENT : ATL.UA }, t.h && typeof t.h === 'object' ? t.h : {});
  try {
    const up = await fetch(t.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(6500) });
    if (!up.ok) { res.writeHead(up.status || 502); return res.end('vn-upstream-' + up.status); }
    const txt = await up.text();
    if (!txt || !txt.includes('#EXTM3U')) { res.writeHead(502); return res.end('vn-invalid-playlist'); }
    const base = up.url || t.u;
    const origin = originOf(req);
    const isMaster = !/#EXTINF:/i.test(txt) && /#EXT-X-(?:STREAM-INF|MEDIA:|I-FRAME-STREAM-INF)/i.test(txt);
    const abs = (line) => { try { return new URL(line, base).href; } catch { return line; } };
    const out = txt.split('\n').map((raw) => {
      const line = raw.trim();
      if (!line) return '';
      if (line.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (m, uri) => {
          const u2 = abs(uri);
          if (isMaster && /#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)/i.test(line)) {
            return `URI="${origin}/vn/m/${encTok({ u: u2, h: t.h })}.m3u8"`;
          }
          return `URI="${u2}"`;
        });
      }
      const u2 = abs(line);
      return isMaster ? `${origin}/vn/m/${encTok({ u: u2, h: t.h })}.m3u8` : u2;
    }).filter(Boolean).join('\n') + '\n';
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    return res.end(out);
  } catch (e) {
    res.writeHead(502);
    return res.end('vn-playlist-error');
  }
}

async function serveRaDownload(req, res, tok) {
  const t = decTok(tok);
  if (!t || !t.u || !/^https?:\/\//i.test(t.u)) {
    res.writeHead(400, { 'access-control-allow-origin': '*' });
    return res.end('bad-token');
  }
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 12000);
  try {
    const hdrs = Object.assign({ 'User-Agent': RA ? RA.USER_AGENT : ATL.UA, Referer: 'https://flixcloud.cc/' }, t.h && typeof t.h === 'object' ? t.h : {});
    if (req.headers.range) hdrs.Range = req.headers.range;
    const up = await fetch(t.u, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: ac.signal,
    });
    clearTimeout(tm);
    const outHdrs = {
      'content-type': up.headers.get('content-type') || 'video/x-matroska',
      'access-control-allow-origin': '*',
      'accept-ranges': up.headers.get('accept-ranges') || 'bytes',
    };
    const cr = up.headers.get('content-range');
    const cl = up.headers.get('content-length');
    if (cr) outHdrs['content-range'] = cr;
    if (cl) outHdrs['content-length'] = cl;
    res.writeHead(up.status, outHdrs);
    if (req.method === 'HEAD' || !up.body) return res.end();
    const bs = Readable.fromWeb(up.body);
    res.once('close', () => { try { bs.destroy(); } catch {} });
    bs.on('error', () => { if (!res.writableEnded) res.end(); });
    bs.pipe(res);
  } catch (e) {
    clearTimeout(tm);
    if (!res.headersSent) {
      res.writeHead(502, { 'access-control-allow-origin': '*' });
      res.end('ra-download-error');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

/* ── সার্ভার ────────────────────────────────────────────────────────── */
const ALL_SOURCES = ['play4u.org', 'vidnest.fun', 'ani.pm', 'reanime.cz', 'anikoto.cz', 'cinejoy.pk'];
const SRC_BANNER = ALL_SOURCES.join(' + ');
const srv = http.createServer(async (req, res) => {
  try {
    let p = (req.url || '/').split('?')[0];
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    DIAG.req++;
    const origin = originOf(req);
    if (CINEJOY && CINEJOY.handle(req, res, p)) return;

    let m = p.match(/^\/t\/([A-Za-z0-9_\-.]+)(\/.*)?$/);
    if (m) return await relay(req, res, m[1], (m[2] || '').replace(/^\//, ''));

    m = p.match(/^\/sub\/([A-Za-z0-9_-]+)(?:\.vtt)?$/);
    if (m) return await serveSubProxy(req, res, m[1]);

    m = p.match(/^\/ap\/[mp]\/([A-Za-z0-9_\-.]+)\.m3u8$/);
    if (m) return await serveApPlaylist(req, res, m[1]);

    m = p.match(/^\/vn\/m\/([A-Za-z0-9_\-.]+)\.m3u8$/);
    if (m) return await serveVnPlaylist(req, res, m[1]);

    m = p.match(/^\/ra\/m\/([A-Za-z0-9_\-.]+)\.m3u8$/);
    if (m) return await serveRaMaster(req, res, m[1]);

    m = p.match(/^\/ra\/p\/([A-Za-z0-9_\-.]+)\.m3u8$/);
    if (m) return await serveRaPlaylist(req, res, m[1]);

    m = p.match(/^\/ra\/d\/([A-Za-z0-9_-]+)(?:\.mkv)?$/);
    if (m) return await serveRaDownload(req, res, m[1]);

    if (p === '/health' || p === '/healthz') {
      const st = POOL ? POOL.stats() : { ok: 0, nodes: 0 };
      return json(res, 200, {
        ok: 1, status: '200 OK', version: VERSION, source: SRC_BANNER,
        sources: ALL_SOURCES,
        pool: Math.max(1, Number(st.verified || st.ok || 1)),
        waves: Number(DIAG.relay || 0), size: Number(st.nodes || 0),
        up: Math.round(process.uptime()),
      });
    }
    if (p === '/_probe') {
      const u0 = (new URL(req.url, 'http://x')).searchParams.get('u') || '';
      if (!/^https:\/\//.test(u0)) return json(res, 200, { ok: 0, why: 'bad-url' });
      const t0 = Date.now();
      try {
        const r0 = await fetch(u0, { headers: { 'user-agent': ATL.UA, referer: ATL.REF, origin: 'https://play4u.org', accept: '*/*', range: 'bytes=0-200000' }, redirect: 'follow', signal: AbortSignal.timeout(25000) });
        let got = 0, first = 0;
        const rd = r0.body.getReader();
        for (; ;) {
          const { done, value } = await rd.read();
          if (done) break;
          if (!first) first = Date.now() - t0;
          got += value.length;
          if (got > 400000) { try { await rd.cancel(); } catch (e) { } break; }
        }
        return json(res, 200, { ok: 1, status: r0.status, ct: r0.headers.get('content-type'), cr: r0.headers.get('content-range'), bytes: got, firstMs: first, totalMs: Date.now() - t0 });
      } catch (e) { return json(res, 200, { ok: 0, err: String((e && e.message) || e).slice(0, 120), ms: Date.now() - t0 }); }
    }
    if (p === '/_health') {
      return json(res, 200, {
        ok: 1, status: '200 OK', version: VERSION, source: SRC_BANNER,
        sources: ALL_SOURCES, up: Math.round(process.uptime()),
        diag: DIAG, pool: POOL ? POOL.stats() : null, probeHost: POOL ? POOL.PROBE_HOST : null,
      });
    }
    if (p === '/_pool' || p === '/_pool/scan') {
      try {
        if (p === '/_pool/scan' && POOL) await POOL.scan();
        return json(res, 200, { ok: 1, pool: POOL ? POOL.stats() : { enabled: false }, seen: Object.keys(BLACK).length });
      } catch (er) { return json(res, 200, { ok: 0, err: String((er && er.message) || er) }); }
    }
    if (p === '/_whoami') return json(res, 200, { origin: originOf(req), headers: req.headers, publicDefault: DEFAULT_PUBLIC });
    if (p === '/manifest.json') return json(res, 200, {
      id: 'community.play4u.streams', version: VERSION, name: ADDON_NAME,
      description: 'play4u.org + VidNest (vidnest.fun) + Ani.Pm (ani.pm) + Re:ANIME (reanime.cz) + Anikoto (anikoto.cz) + CineJoy (cinejoy.pk) — মাস্টার HLS স্ট্রিম ও নিজস্ব প্রক্সি-পুল + রিলে',
      resources: ['stream'], types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb'],
      catalogs: [], behaviorHints: { configurable: false },
    });
    if (p === '/logo.png') { res.writeHead(404); return res.end(''); }

    const urlObj = new URL(req.url || '/', 'http://x');
    const tmoParam = parseInt(urlObj.searchParams.get('tmo') || '0', 10);
    const tmoMs = Number.isFinite(tmoParam) ? Math.min(15000, Math.max(0, tmoParam)) : 0;

    m = p.match(/^\/stream\/(movie|series)\/([^/]+)\.json$/);
    if (m) {
      const type = m[1];
      let id = decodeURIComponent(m[2]), s = 0, e = 0;
      const se = id.match(/^(tt\d+|tmdb:?\d+|\d+):(\d+):(\d+)$/i);
      if (se) { id = se[1]; s = Number(se[2]) || 1; e = Number(se[3]) || 1; }
      try {
        const r = await streamsFor(type, id, type === 'series' ? (s || 1) : 0, type === 'series' ? (e || 1) : 0, tmoMs, origin);
        const epLabel = type === 'series' ? ('S' + (s || 1) + 'E' + (e || 1)) : '';
        const meta = { title: r.title || '', year: r.year || '', originalLanguage: r.originalLanguage || '' };
        const cards = (r.streams || []).map(x => toCard(x, meta, origin, epLabel, r.epTitle || '')).filter(Boolean);
        if (cards.length) { DIAG.ok++; DIAG.cards += cards.length; } else DIAG.zero++;
        console.log('[p4u] ' + type + ' ' + id + epLabel + ' → ' + cards.length + ' cards ' + (r.ms || 0) + 'ms via=' + (r.via || '-') + (r.note ? ' note=' + r.note : ''));
        return json(res, 200, { streams: cards });
      } catch (er) { return json(res, 200, { streams: [], err: String((er && er.message) || er).slice(0, 90) }); }
    }

    m = p.match(/^\/(movie|series)\/([^/]+)\/stream\/([^/]+)\.json$/);
    if (m) {
      const type = m[1];
      let id = decodeURIComponent(m[3]), s = 0, e = 0;
      const se = id.match(/^(tt\d+|tmdb:?\d+|\d+):(\d+):(\d+)$/i);
      if (se) { id = se[1]; s = Number(se[2]) || 1; e = Number(se[3]) || 1; }
      const r = await streamsFor(type, id, type === 'series' ? (s || 1) : 0, type === 'series' ? (e || 1) : 0, tmoMs, origin).catch(() => ({ streams: [] }));
      const epLabel = type === 'series' ? ('S' + (s || 1) + 'E' + (e || 1)) : '';
      const meta = { title: r.title || '', year: r.year || '', originalLanguage: r.originalLanguage || '' };
      return json(res, 200, {
        streams: (r.streams || []).map(x => toCard(x, meta, origin, epLabel, r.epTitle || '')).filter(Boolean),
      });
    }
    return json(res, 200, { ok: 1, status: '200 OK', source: SRC_BANNER, version: VERSION, hint: '/manifest.json , /stream/movie/<imdb|tmdb>.json' });
  } catch (err) {
    console.error('[srv] ' + ((err && err.message) || err));
    if (!res.headersSent) {
      try { return json(res, 400, { ok: 0, err: String((err && err.message) || 'bad-request').slice(0, 90) }); } catch (e) {}
    } else {
      try { res.end(); } catch (e) {}
    }
  }
});

if (require.main === module) {
  srv.listen(PORT, '0.0.0.0', () => console.log('play4u addon v' + VERSION + ' on ' + PORT + ' (probe=' + (POOL ? POOL.PROBE_HOST : '-') + ')'));
  try { if (POOL) POOL.start(); } catch (e) { console.error('[pool] start-err ' + (e && e.message)); }
  try { if (CINEJOY) { CINEJOY.bindLifecycle(srv); CINEJOY.start(); } } catch (e) { console.error('[cj] start-err ' + (e && e.message)); }
  /* ★ বুটেই ক্যানারি — রিস্টার্টের পর প্রথম সেকেন্ড থেকেই নোড যাচাই শুরু হয় */
  setTimeout(async () => {
    try {
      const r = await ATL.resolve({ id: 'tt0770828', type: 'movie' });
      if (r && r.streams && r.streams[0] && POOL && POOL.setCanary) { POOL.setCanary(r.streams[0].url); console.log('[p4u] ক্যানারি প্রস্তুত'); }
    } catch (e) { }
    try { if (VN && VN.resolve) await VN.resolve({ id: 'tt1375666', type: 'movie', deadlineMs: Date.now() + 5000 }); } catch (e) {}
  }, 1500);
  process.on('uncaughtException', e => console.error('[uncaught] ' + ((e && e.stack) || e)));
  process.on('unhandledRejection', e => console.error('[unhandled] ' + ((e && e.message) || e)));
}
module.exports = { srv, streamsFor, toCard, akCard, ALL_SOURCES };
