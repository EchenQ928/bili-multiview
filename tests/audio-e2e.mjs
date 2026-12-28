// Exercise the WebKit media element, not just the mix calculated in JS.
// This synthetic page never contacts a room or plays any user audio.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webkit } from 'playwright';

const browser = await webkit.launch({ headless: true });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<button>Start</button><video muted></video>',
      });
    if (!/^\/(?:CoachBus|AudioEngine|ProgramOutput|PcmFeed|Leveler)\.js$/.test(pathname))
      return route.abort();
    const file = new URL('../src/audio' + pathname, import.meta.url);
    return route.fulfill({ contentType: 'text/javascript', body: await readFile(file, 'utf8') });
  });
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    const { CoachTrack } = await import('/CoachBus.js');
    const { AudioEngine } = await import('/AudioEngine.js');
    const output = await import('/ProgramOutput.js');
    const elements = [];
    const create = document.createElement.bind(document);
    document.createElement = (tag, ...args) => {
      const el = create(tag, ...args);
      if (tag === 'audio') {
        el.volume = 0;
        elements.push(el);
      }
      return el;
    };
    document.querySelector('button').onclick = () => {
      const ctx = new AudioContext();
      ctx.resume();
      output.unlockOutput(ctx, true);
      const video = document.querySelector('video');
      const engine = new AudioEngine();
      const detach = engine.attach(1, video);
      engine.unlock();
      window.test = { ctx, output, elements, video, engine, detach, CoachTrack };
    };
  });
  await page.click('button');
  await page.waitForFunction(() => window.test.elements[0]?.onpause != null, null, { timeout: 4500 });
  const result = await page.evaluate(async () => {
    const { ctx, output, elements, video, engine, detach, CoachTrack } = window.test;
    const [el] = elements;
    const stream = el.srcObject;
    const coach = new CoachTrack(ctx, 1, 8000);
    const next = new CoachTrack(ctx, 2, 8000);
    const failures = [];
    let samples = 0;
    const check = mode => {
      output.checkOutput(ctx);
      if (
        el.srcObject !== stream ||
        el.paused ||
        !stream.active ||
        el.muted !== (mode !== 'coach') ||
        video.muted !== (mode !== 'player')
      )
        failures.push(mode);
      samples++;
    };
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    check('idle');
    for (let i = 0; i < 12; i++) {
      engine.applyMix({});
      coach.gain(0.9);
      await frame();
      check('coach');
      coach.gain(0);
      next.gain(0.7);
      await frame();
      check('coach');
      next.gain(0);
      output.syncOutputMute(ctx);
      if (!el.muted) failures.push('late mute');
      engine.applyMix({ 1: { gain: 1 } });
      await frame();
      check('player');
      engine.applyMix({}, 0, true);
      await frame();
      check('muted');
    }
    detach();
    coach.close();
    next.close();
    output.closeOutput(ctx);
    await ctx.close();
    return { samples, elements: elements.length, released: el.muted && !el.srcObject, failures };
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(result, { samples: 49, elements: 1, released: true, failures: [] });
  console.log('WebKit audio', result);
} finally {
  await browser.close();
}
