import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {tsImport} from 'tsx/esm/api';

const artifacts = path.resolve('artifacts');
const extension = path.resolve('dist');
const live = process.argv.includes('--live') || process.env.SITRANSLATE_LIVE_SMOKE === '1';
const report = {muted: true, offline: [], live: []};
await mkdir(artifacts, {recursive: true});

async function isolatedBrowser(loadExtension, run) {
  const profile = await mkdtemp(path.join(artifacts, 'smoke-profile-'));
  let context;
  try {
    const args = ['--mute-audio', '--disable-background-networking'];
    if (loadExtension) args.push(`--disable-extensions-except=${extension}`, `--load-extension=${extension}`);
    context = await chromium.launchPersistentContext(profile, {channel: 'chromium', headless: true, args});
    context.setDefaultTimeout(12_000);
    return await run(context);
  } finally {
    try { await context?.close(); }
    finally {
      if (path.dirname(path.resolve(profile)) !== artifacts) throw new Error('Unexpected profile path');
      await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    }
  }
}

const timedtext = 'https://www.youtube.com/api/timedtext?v=smoke&lang=en';
const track = {baseUrl: timedtext, languageCode: 'en', vssId: '.en'};
const fixtures = [
  {
    site: 'youtube', url: 'https://www.youtube.com/watch?v=smoke', bar: '.ytp-right-controls-left',
    html: `<div class="ytp-right-controls"><div class="ytp-right-controls-left"><button>CC</button></div></div>
      <script>window.ytInitialPlayerResponse = {videoDetails:{videoId:'smoke'},
        captions:{playerCaptionsTracklistRenderer:{captionTracks:[${JSON.stringify(track)}]}}};</script>`,
    texts: ['Current cue.', 'Future cue.']
  },
  {
    site: 'bilibili', url: 'https://www.bilibili.com/bangumi/play/ep123', bar: '.squirtle-controller-wrap-right',
    html: `<div class="squirtle-controller-wrap-right"><button>CC</button></div>
      <div class="squirtle-subtitle-item-text">Squirtle caption.</div>`,
    texts: ['Squirtle caption.']
  },
  {
    site: 'twitch', url: 'https://www.twitch.tv/fixture', bar: '.player-controls__right-control-group',
    html: `<div class="player-controls__right-control-group"><button>CC</button></div>
      <div data-a-target="player-captions-container"><div class="player-captions-container">
        <div>One Twitch line.</div><div hidden>Old line.</div></div></div>`,
    texts: ['One Twitch line.']
  }
];

async function offline(context) {
  // The extension worker talks only to this loopback model. All site traffic is fulfilled locally.
  const translations = [], formats = [], errors = [];
  const model = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    try {
      let data = '';
      for await (const chunk of req) data += chunk;
      const blocks = JSON.parse(JSON.parse(data).messages[1].content).blocks;
      const segments = blocks.flatMap(b => b.segments).map(({id, text}) => {
        translations.push(text);
        return {id, text: '译文 ' + text};
      });
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({segments})}, finish_reason: 'stop'}]}));
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => model.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + model.address().port;
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin || url.protocol === 'chrome-extension:') return route.continue();
      const fixture = fixtures.find(f => f.url === url.href);
      if (fixture) return route.fulfill({contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <style>button{height:36px} .ytp-right-controls-left{height:48px}</style>
        <div id="movie_player"><video muted width="720" height="405"></video>${fixture.html}</div>`});
      if (url.origin === 'https://www.youtube.com' && url.pathname === '/api/timedtext') {
        const p = url.searchParams;
        if (p.has('observed')) return route.fulfill({body: ''});
        const fmt = p.get('fmt');
        formats.push([fmt, p.get('pot'), p.get('potc')]);
        const valid = fmt === 'vtt' && p.get('pot') === 'fixture' && p.get('potc') === '1';
        return route.fulfill({contentType: 'text/vtt', body: valid
          ? 'WEBVTT\n\n00:00.000 --> 00:03.000 align:start\n<c>Current</c> cue.\n\n00:00:08.000 --> 00:00:10.000\nFuture cue.'
          : ''});
      }
      return route.abort();
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const ui = await context.newPage();
    await ui.goto('chrome-extension://' + new URL(worker.url()).host + '/options.html');
    const rpc = (type, extra = {}) => ui.evaluate(async message => {
      const reply = await chrome.runtime.sendMessage(message);
      if (!reply?.ok) throw new Error(reply?.error || message.type);
      return reply.data;
    }, {type, ...extra});
    const settings = await rpc('settings:get');
    Object.assign(settings.profiles[0], {type: 'compatible', baseUrl: origin + '/v1',
      apiKey: 'offline-fixture', model: 'offline', stream: false});
    await rpc('settings:save', {settings});
    for (const fixture of fixtures) {
      const page = await context.newPage();
      const result = {site: fixture.site, status: 'failed'};
      report.offline.push(result);
      page.on('pageerror', e => errors.push(e.message));
      try {
        const before = translations.length;
        await page.goto(fixture.url);
        await page.bringToFront();
        const controls = page.locator(fixture.bar + ' > #si-player-controls');
        await controls.waitFor();
        if (fixture.site === 'youtube') {
          await page.evaluate(url => fetch(url).then(r => r.text()), timedtext + '&observed=1&pot=fixture&potc=1');
          await page.waitForFunction(() => performance.getEntriesByType('resource').some(e => e.name.includes('observed=1')));
          assert.deepEqual(formats, []);
        }
        await controls.locator('#toggle').click();
        assert.equal(translations.length, before);
        await controls.locator('#captions').click();
        const end = Date.now() + 12_000;
        let state;
        do {
          await delay(60);
          state = await rpc('video:status');
          if (state.completed >= fixture.texts.length || state.state === 'error') break;
        } while (Date.now() < end);
        assert.equal(state.completed, fixture.texts.length, state.message);
        assert.deepEqual(translations.slice(before), fixture.texts);
        if (fixture.site === 'youtube') {
          assert.deepEqual(formats, ['json3', null, 'vtt'].map(fmt => [fmt, 'fixture', '1']));
          assert.match(state.source, /YouTube 字幕/);
          assert.equal(await page.locator('video').evaluate(v => v.currentTime), 0);
        }
        await page.locator('[data-si-owned="video"]').waitFor();
        assert.deepEqual(errors, []);
        await rpc('video:action', {action: 'stop'});
        Object.assign(result, {status: 'passed', translated: state.completed});
        console.log('PASS offline', fixture.site);
      } catch (error) {
        result.error = error.message;
        console.error('FAIL offline', fixture.site, error.message);
        process.exitCode = 1;
      } finally { await page.close(); }
    }
  } finally { await new Promise(resolve => model.close(resolve)); }
}

const targets = {
  youtube: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  bilibili: 'https://www.bilibili.com/video/BV1xx411c7mD',
  twitch: 'https://www.twitch.tv/nasa'
};

// The caller closes the entire one-site context. Closing a single tab during navigation
// can hang Chromium when a gate is reported before the document commits.
async function probe(context, site, url, selector) {
  const page = context.pages()[0] ?? await context.newPage();
  const skipped = reason => ({site, status: 'skipped_or_gated', reason});
  let stop, timer;
  const halted = new Promise(resolve => {
    stop = reason => resolve(skipped(reason));
    timer = setTimeout(() => stop('timeout'), 12_000);
  });
  page.on('request', request => {
    if (/\/cdn-cgi\/challenge|challenges\.cloudflare\.com|\/recaptcha\/|hcaptcha\.com|\/captcha\/|\/turnstile\//i.test(request.url())) stop('challenge');
    if (request.isNavigationRequest() && /\/login\b|\/signin\b|accounts\.google\.com|consent\.youtube\.com|passport\.bilibili\.com/i.test(request.url())) stop('login_or_consent');
  });
  page.on('response', res => {
    if ([401, 403, 429].includes(res.status()) || res.headers()['cf-mitigated'] === 'challenge') stop('http_' + res.status());
  });
  page.on('crash', () => stop('page_crash'));
  async function inspect() {
    const response = await page.goto(url, {waitUntil: 'commit', timeout: 12_000});
    if (!response?.ok()) return skipped('http_' + (response?.status() ?? 'unavailable'));
    const snapshot = await page.waitForFunction(bar => {
      const text = document.title + ' ' + (document.body?.innerText ?? '').slice(0, 3000);
      if (document.querySelector('iframe[src*="captcha" i], [id*="captcha" i], .cf-turnstile, #challenge-form, input[type=password]') ||
          /captcha|turnstile|verify (that )?you|confirm you.re not a bot|just a moment|checking your browser|access denied|unusual traffic|sign in to (watch|continue)|log in to (watch|continue)|人机验证|安全验证|请先登录|登录后观看|访问受限/i.test(text)) {
        return 'gated';
      }
      if (document.querySelector(bar)) return 'matched';
      return document.readyState === 'complete' ? 'not_found' : false;
    }, selector, {timeout: 12_000});
    const status = await snapshot.jsonValue();
    return status === 'gated' ? skipped('challenge_or_login') : {site, status};
  }
  try {
    return await Promise.race([halted, inspect()]);
  } catch { return skipped('network_or_timeout'); }
  finally { clearTimeout(timer); }
}

try {
  await isolatedBrowser(true, offline);
  if (live && !process.exitCode) {
    const {PLAYER_CONTROL_BARS} = await tsImport('../src/core/player.ts', import.meta.url);
    for (const [site, url] of Object.entries(targets)) {
      const result = await isolatedBrowser(false, context => probe(context, site, url, PLAYER_CONTROL_BARS[site]));
      report.live.push(result);
      console.log('LIVE', site, result.status);
    }
  }
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  await writeFile(path.join(artifacts, 'smoke-sites.json'), JSON.stringify(report, null, 2) + '\n');
}
