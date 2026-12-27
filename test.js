'use strict';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const AK = require('./ak-source');
const ADDON = require('./p4u-addon');
const POOL = require('./p4u-pool');
const TMDB = require('./tmdb');

async function main() {
  let passed = 0;
  function check(name, fn) {
    return Promise.resolve().then(fn).then(() => {
      passed++;
      console.log('PASS', name);
    });
  }

  await check('syntax check all JS files', () => {
    const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.js'));
    for (const f of files) {
      execFileSync(process.execPath, ['--check', path.join(__dirname, f)], { stdio: 'pipe' });
    }
  });

  await check('AK AES-256-CBC roundtrip', () => {
    const key = Buffer.from('i?LMTAx0Q6,:}50U', 'utf8');
    const iv = Buffer.from("W0;27ToaUpl_P%'c", 'utf8');
    // Match the decrypt key/iv padding logic in ak-source.js
    const k32 = Buffer.alloc(32, 0);
    Buffer.from('i?LMTAx0Q6,:}50U', 'utf8').copy(k32);
    const cipher = crypto.createCipheriv('aes-256-cbc', k32, iv);
    const sample = JSON.stringify({ file: 'https://megap.shiora.top/test/master.m3u8' });
    const enc = Buffer.concat([cipher.update(sample, 'utf8'), cipher.final()]).toString('base64');
    const dec = AK.decryptAesCbc(enc);
    assert.deepStrictEqual(dec, { file: 'https://megap.shiora.top/test/master.m3u8' });
  });

  await check('AK parseMasterQuality extracts highest height', () => {
    const m3u8 = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      '360.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1920x1080',
      '1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
      '720.m3u8',
    ].join('\n');
    assert.strictEqual(AK.parseMasterQuality(m3u8), '1080');
  });

  await check('AK buildSubtitles excludes thumbnails.vtt and normalizes ISO-639-2', () => {
    const subs = AK.buildSubtitles([
      { kind: 'thumbnails', file: 'https://cdn.example/preview/thumbnails.vtt' },
      { kind: 'captions', label: 'English', file: 'https://cdn.example/eng.vtt' },
      { kind: 'captions', label: 'Spanish - Latin America', file: 'https://cdn.example/spa.vtt' },
    ], {});
    assert.strictEqual(subs.length, 2);
    assert.strictEqual(subs[0].lang, 'eng');
    assert.strictEqual(subs[1].lang, 'spa');
  });

  await check('AK season parsing and title matching guards', () => {
    assert.strictEqual(AK.parseSeasonNumber('Solo Leveling Season 2: Arise from the Shadow'), 2);
    assert.strictEqual(AK.parseSeasonNumber('Attack on Titan Season 4: Part 2'), 4);
    assert.strictEqual(AK.parseSeasonNumber('Attack on Titan: Final Season Part 2'), null);
    assert.strictEqual(AK.parseSeasonNumber('One Piece'), null);
    const s1Score = AK.scoreTitleMatch('Solo Leveling', '', 'Solo Leveling', 2);
    const s2Score = AK.scoreTitleMatch('Solo Leveling Season 2: Arise from the Shadow', '', 'Solo Leveling Season 2', 2);
    assert.ok(s2Score > s1Score, `expected S2 score (${s2Score}) > S1 score (${s1Score})`);
    assert.strictEqual(AK.scoreTitleMatch('Dandadan', '', 'Dan Da Dan', 1), 1);
    const unrelatedSeason = AK.scoreTitleMatch('Blue Box Season 2', '', 'Demon Slayer: Kimetsu no Yaiba Season 2', 2);
    assert.ok(unrelatedSeason < 0.3, `unrelated title with Season 2 must score < 0.3, got ${unrelatedSeason}`);
  });

  await check('p4u-addon akCard & toCard contract', () => {
    const s = {
      _source: 'ak',
      url: 'https://megap.shiora.top/abc/master.m3u8',
      quality: '1080',
      audio: 'Japanese',
      audioList: ['Japanese'],
      server: 'HD-1',
      headers: { 'User-Agent': AK.USER_AGENT, Referer: 'https://megaplay.buzz/', Origin: 'https://megaplay.buzz' },
      subtitles: [
        { id: 'ak-0', url: 'https://cdn.example/eng.vtt', lang: 'eng', headers: { Referer: 'https://megaplay.buzz/' } },
      ],
    };
    const c = ADDON.toCard(s, { title: 'Solo Leveling', year: '2024' }, 'https://example.com', 'S1E1', 'I\'m Used to It');
    assert.strictEqual(c._addon, 'Anikoto');
    assert.strictEqual(c._srv, 'HD-1');
    assert.strictEqual(c._lang, 'Japanese');
    assert.strictEqual(c._q, '1080');
    assert.strictEqual(c.name, '▥ 1080 ▥');
    assert.ok(c.title.includes('\u2318 Anikoto \u2317'));
    assert.strictEqual(c.behaviorHints.proxyHeaders.request.Referer, 'https://megaplay.buzz/');
    assert.strictEqual(c.subtitles.length, 1);
    assert.match(c.subtitles[0].url, /^https:\/\/example\.com\/sub\/[A-Za-z0-9_-]+\.vtt$/);
    assert.strictEqual(c.subtitles[0].headers, undefined);
  });

  await check('p4u-addon Play4u single master card contract', () => {
    const c = ADDON.toCard({
      server: 'Play4u',
      url: 'https://furiosamedia.vip/range/abc.html',
      quality: '1080',
      audio: 'Multi',
      audioList: ['Hindi', 'English', 'Tamil'],
      pick: '',
    }, { title: 'Man of Steel', year: '2013' }, 'https://example.com', '', '');
    assert.strictEqual(c.name, '▥ 1080 ▥');
    assert.match(c.url, /^https:\/\/example\.com\/t\/[^/]+\/master\.m3u8\?cb=/);
    assert.strictEqual(c.behaviorHints.notWebReady, false);
    assert.strictEqual(c.behaviorHints.filename, 'play4u.m3u8');
    assert.strictEqual(c.behaviorHints.proxyHeaders, undefined);
    assert.strictEqual(c.bingeGroup, 'p4u|1080|multi');
    const tok = c.url.split('/t/')[1].split('/')[0];
    const dec = JSON.parse(Buffer.from(tok, 'base64url').toString('utf8'));
    assert.strictEqual(dec.p, '');
  });

  await check('p4u-pool 3x capacity and tmdb parseStremioId', () => {
    assert.ok(POOL.GOAL >= 90, `expected 3x GOAL >= 90, got ${POOL.GOAL}`);
    assert.ok(POOL.WORKERS >= 72, `expected 3x WORKERS >= 72, got ${POOL.WORKERS}`);
    const parsed = TMDB.parseStremioId('series', 'tt21209876:2:1');
    assert.deepStrictEqual(parsed, {
      tmdbId: null,
      imdbId: 'tt21209876',
      isSeries: true,
      season: 2,
      episode: 1,
    });
    assert.deepStrictEqual(TMDB.parseStremioId('series', 'tmdb127532:1:3'), {
      tmdbId: '127532',
      imdbId: null,
      isSeries: true,
      season: 1,
      episode: 3,
    });
    assert.deepStrictEqual(TMDB.parseStremioId('movie', 'tmdb27205'), {
      tmdbId: '27205',
      imdbId: null,
      isSeries: false,
      season: null,
      episode: null,
    });
  });

  await check('vn-source ANIME_SERVERS and vnCard proxyHeaders contract', () => {
    const VN = require('./vn-source');
    assert.ok(Array.isArray(VN.ANIME_SERVERS) && VN.ANIME_SERVERS.some((s) => s.path === 'animehub'));
    assert.ok(VN.ANIME_SERVERS.some((s) => s.path === 'aniwave_hls'));
    const c = ADDON.toCard({
      _source: 'vn',
      url: 'https://eu-cdn1.winghoster.site/cdn/test.m3u8',
      quality: '720',
      audio: 'Japanese',
      audioList: ['Japanese', 'English'],
      server: 'AnimeHub',
      headers: { 'User-Agent': VN.USER_AGENT, Referer: 'https://play2.echovideo.ru/' },
    }, { title: 'Dandadan', year: '2024' }, 'https://example.com', 'S1E1', '');
    assert.strictEqual(c._addon, 'VidNest');
    assert.strictEqual(c._srv, 'AnimeHub');
    assert.strictEqual(c._lang, 'Japanese');
    assert.strictEqual(c.behaviorHints.proxyHeaders.request.Referer, 'https://play2.echovideo.ru/');
  });

  await check('vidrift & pikashow completely removed and tmdb originalLanguage', async () => {
    const VN = require('./vn-source');
    assert.strictEqual(VN.normLang('Original', 'English'), 'English');
    assert.strictEqual(VN.normLang('Original', ''), 'Original');

    assert.ok(!fs.existsSync(path.join(__dirname, 'pikashow-source.js')));
    assert.ok(!fs.existsSync(path.join(__dirname, 'vidrift-source.js')));
    assert.ok(!ADDON.ALL_SOURCES.some(s => /pikashow|vidrift/i.test(s)));

    const m = await TMDB.resolveMeta('movie', 'tt0468569');
    assert.strictEqual(m.originalLanguage, 'English');
  });

  await check('RA decodeXorManifest & absolutizeSubPlaylist proxy relay', () => {
    const RA = require('./ra-source');
    const pk = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
    const plain = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:5,\nhttps://vault-96.shivercdn.top/_v7/abc/seg-0.png\n';
    const xored = Buffer.from(Buffer.from(plain, 'utf8').map((b, i) => b ^ pk[i % pk.length])).toString('base64');
    const dec = RA.decodeXorManifest(xored, pk);
    assert.strictEqual(dec, plain);
    const out = RA.absolutizeSubPlaylist(dec, 'https://fetch11.flixcloud.cc/_v7/abc/video.m3u8', 'https://nexa.example', (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), true);
    assert.ok(out.includes('https://nexa.example/t/'), 'shivercdn segments must be relayed via /t/');
    assert.ok(out.includes('key.bin'), 'key.bin URI must be preserved');
  });

  await check('p4u-addon ALL_SOURCES and HTTP manifest/_health', async () => {
    assert.ok(ADDON.ALL_SOURCES.includes('anikoto.cz'));
    assert.ok(ADDON.ALL_SOURCES.includes('cinejoy.pk'));
    const cjCfg = require('./cj-runtime/cinejoy.cjs').cleanConfig({});
    assert.ok(!cjCfg.servers.includes('Polaris'), 'CineJoy Polaris must be excluded by default');
    const akProxyCard = ADDON.toCard({
      _source: 'ak',
      url: 'https://ncdn.imgnex.top/anime/abc/master.m3u8',
      quality: '1080',
      audio: 'Japanese',
      audioList: ['Japanese'],
      server: 'Vidstream-1',
      headers: { 'User-Agent': AK.USER_AGENT, Referer: 'https://megaplay.buzz/', Origin: 'https://megaplay.buzz' },
    }, { title: 'Solo Leveling', year: '2024' }, 'https://example.com', 'S1E1', '');
    assert.match(akProxyCard.url, /^https:\/\/example\.com\/t\/[^/]+\/master\.m3u8$/);
    assert.strictEqual(akProxyCard.behaviorHints.notWebReady, false);
    await new Promise((resolve, reject) => {
      ADDON.srv.listen(0, '127.0.0.1', async () => {
        try {
          const port = ADDON.srv.address().port;
          const base = `http://127.0.0.1:${port}`;
          const m = await (await fetch(`${base}/manifest.json`)).json();
          assert.ok(m.description.includes('Anikoto (anikoto.cz)'));
          assert.strictEqual(m.version, require('./package.json').version);
          const h = await (await fetch(`${base}/_health`)).json();
          assert.strictEqual(h.ok, 1);
          assert.ok(h.sources.includes('anikoto.cz'));
          const badSub = await fetch(`${base}/sub/bad-token.vtt`);
          assert.strictEqual(badSub.status, 400);
          resolve();
        } catch (err) {
          reject(err);
        } finally {
          ADDON.srv.close();
        }
      });
    });
  });

  console.log(`\nALL ${passed} NEXA TESTS PASSED`);
}

main().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
