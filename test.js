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

  await check('vidrift-source servers, strict lyra exclusion, vrCard & tmdb originalLanguage', async () => {
    const VR = require('./vidrift-source');
    const VN = require('./vn-source');
    assert.strictEqual(VN.normLang('Original', 'English'), 'English');
    assert.strictEqual(VN.normLang('Original', ''), 'Original');

    // Strictly exclude lyra everywhere
    assert.strictEqual(VR.isExcludedServer('lyra'), true);
    assert.strictEqual(VR.isExcludedServer('Lyra'), true);
    assert.ok(!VR.MAIN_SERVERS.includes('lyra'));
    assert.ok(!VR.ANIME_SERVERS.includes('lyra'));
    for (const s of ['bigbang', 'atlas', 'orion', 'vela', 'titan', 'evion', 'vexon', 'selfhost']) {
      assert.ok(VR.MAIN_SERVERS.includes(s), `missing ${s}`);
    }
    assert.ok(VR.ANIME_SERVERS.includes('anime'));
    assert.ok(VR.ANIME_SERVERS.includes('animedub'));

    // Baked embedMeta extraction includes BigBang + BigBang 2 + Orion
    const baked = VR.buildBakedStreamsFromMeta({
      bigbangUrl: 'https://cdn.example/bb1.m3u8',
      bigbangFallback: 'https://cdn.example/bb2.m3u8',
      evionUrl: 'https://cdn.example/ev.m3u8',
      orionStreams: [{ name: 'Orion · Hindi', url: 'https://cdn.example/or.m3u8', type: 'hls' }],
    }, { originalLanguage: 'English' });
    assert.strictEqual(baked.length, 4);
    assert.strictEqual(baked[0].server, 'BigBang');
    assert.strictEqual(baked[1].server, 'BigBang 2');
    assert.strictEqual(baked[3].audio, 'Hindi');

    // vrCard builds relay HLS card and rejects lyra
    assert.strictEqual(ADDON.toCard({ _source: 'vr', server: 'lyra', url: 'https://cdn.example/x.m3u8' }, { title: 'Test' }, 'https://example.com', '', ''), null);

    const hlsCard = ADDON.toCard({
      _source: 'vr',
      type: 'hls',
      needsProxy: true,
      url: 'https://cdn.example/master.m3u8',
      quality: '1080',
      audio: 'English',
      audioList: ['English', 'Hindi'],
      server: 'BigBang',
      headers: { Referer: 'https://embed.vidrift.net/' },
    }, { title: 'The Dark Knight', year: '2008' }, 'https://example.com', '', '');
    assert.strictEqual(hlsCard._addon, 'VidRift');
    assert.strictEqual(hlsCard._srv, 'BigBang');
    assert.ok(hlsCard.url.startsWith('https://example.com/t/'));
    assert.ok(hlsCard.url.includes('/master.m3u8'));

    const mkvCard = ADDON.toCard({
      _source: 'vr',
      type: 'mkv',
      url: 'https://cdn.example/movie.mkv',
      quality: '2160',
      audio: 'Dual Audio',
      audioList: ['English', 'Hindi'],
      server: 'BigBang 2',
    }, { title: 'Inception', year: '2010' }, 'https://example.com', '', '');
    assert.strictEqual(mkvCard._addon, 'VidRift');
    assert.strictEqual(mkvCard.behaviorHints.proxyHeaders.request.Referer, 'https://vidrift.net/');

    // Ensure PikaShow is completely gone
    assert.ok(!fs.existsSync(path.join(__dirname, 'pikashow-source.js')));
    assert.ok(!ADDON.ALL_SOURCES.some(s => /pikashow/i.test(s)));
    assert.ok(ADDON.ALL_SOURCES.includes('vidrift.net'));

    const m = await TMDB.resolveMeta('movie', 'tt0468569');
    assert.strictEqual(m.originalLanguage, 'English');
  });

  await check('p4u-addon ALL_SOURCES and HTTP manifest/_health', async () => {
    assert.ok(ADDON.ALL_SOURCES.includes('anikoto.cz'));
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
