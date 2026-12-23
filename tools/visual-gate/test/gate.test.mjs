import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../lib/browser.mjs';
import { captureScreens } from '../lib/capture.mjs';
import { diffPngs } from '../lib/diff.mjs';
import { buildPrompt, parseVerdict, reviewScreen } from '../lib/p4.mjs';
import { compareDirs } from '../lib/gate.mjs';
import { serve } from './fixture/app.mjs';
import { readFile } from 'node:fs/promises';

const config = {
  app: 'fixture',
  screens: [{ id: 'home', path: '/', waitFor: '.card' }],
  noise: { maskSelectors: ['#ts'], notes: ['The header clock changes every run.'] },
};

async function shots(variant, dir, browser) {
  const s = await serve(variant);
  try { await captureScreens(browser, config, s.url, dir); } finally { s.server.close(); }
}

test('capture is 1280x720 and masked noise produces zero boxes', async () => {
  const browser = await launch();
  try {
    const d = await mkdtemp(join(tmpdir(), 'p4-'));
    await shots('base', join(d, 'a'), browser);
    await shots('clean', join(d, 'b'), browser);
    const a = await readFile(join(d, 'a/home.png'));
    assert.equal(a.readUInt32BE(16), 1280);
    assert.equal(a.readUInt32BE(20), 720);
    const page = await browser.newPage();
    const diff = await diffPngs(page, a, await readFile(join(d, 'b/home.png')));
    assert.equal(diff.boxes.length, 0);
  } finally { await browser.close(); }
});

test('seeded regression gives boxes, an annotated image, and crops', async () => {
  const browser = await launch();
  try {
    const d = await mkdtemp(join(tmpdir(), 'p4-'));
    await shots('base', join(d, 'a'), browser);
    await shots('regress', join(d, 'b'), browser);
    const page = await browser.newPage();
    const diff = await diffPngs(page, await readFile(join(d, 'a/home.png')), await readFile(join(d, 'b/home.png')));
    assert.ok(diff.boxes.length >= 1 && diff.boxes.length <= 10);
    assert.equal(diff.crops.length, diff.boxes.length);
    assert.ok(diff.annotated.length > 1000);
    assert.ok(diff.crops[0].after.length > 100);
  } finally { await browser.close(); }
});

test('box count is capped at 10 on a many-change screen', async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    const mkPng = async (n) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.setContent(`<body style="margin:0;background:#fff">${Array.from({ length: n }, (_, i) => `<div style="position:absolute;left:${(i % 6) * 200 + 10}px;top:${Math.floor(i / 6) * 200 + 10}px;width:40px;height:40px;background:#000"></div>`).join('')}</body>`);
      return page.screenshot();
    };
    const diff = await diffPngs(page, await mkPng(0), await mkPng(30));
    assert.equal(diff.boxes.length, 10);
  } finally { await browser.close(); }
});

test('size mismatch shows up as a diff', async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<body style="margin:0;background:#fff;height:2000px"></body>');
    await page.setViewportSize({ width: 1280, height: 720 });
    const a = await page.screenshot();
    await page.setViewportSize({ width: 1280, height: 800 });
    const b = await page.screenshot();
    const diff = await diffPngs(page, a, b);
    assert.ok(diff.boxes.length >= 1);
  } finally { await browser.close(); }
});

test('parseVerdict repairs a pass that lists a regression and rejects junk', () => {
  assert.equal(parseVerdict('{"verdict":"pass","boxes":[{"id":1,"class":"regression","reason":"x"}],"summary":"s"}').verdict, 'fail');
  assert.equal(parseVerdict('```json\n{"verdict":"pass","boxes":[],"summary":"ok"}\n```').verdict, 'pass');
  assert.throws(() => parseVerdict('nope'));
  assert.throws(() => parseVerdict('{"boxes":[]}'));
});

test('prompt carries the noise table and intent', () => {
  const p = buildPrompt({ screenId: 'home', noise: { notes: ['clock ticks'] }, intent: 'rename Save to Apply', boxes: [{ id: 1 }] });
  assert.match(p, /clock ticks/);
  assert.match(p, /rename Save to Apply/);
});

function fakeFetch(replies) {
  const calls = [];
  const f = async (url, init) => {
    calls.push(url);
    const r = replies.shift();
    if (r instanceof Error) throw r;
    if (r.status && r.status !== 200) return { ok: false, status: r.status, text: async () => 'boom' };
    const body = url.includes('anthropic') ? { content: [{ type: 'text', text: r.text }], usage: {} } : { choices: [{ message: { content: r.text } }], usage: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  f.calls = calls;
  return f;
}
const diff1 = { boxes: [{ id: 1 }], annotated: Buffer.from('a'), crops: [{ id: 1, before: Buffer.from('b'), after: Buffer.from('c') }] };
const env = { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' };
const pass = '{"verdict":"pass","boxes":[{"id":1,"class":"noise","reason":"clock"}],"summary":"fine"}';
const fail = '{"verdict":"fail","boxes":[{"id":1,"class":"regression","reason":"bad"}],"summary":"broken"}';

test('zero boxes passes without any model call', async () => {
  const f = fakeFetch([]);
  const r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: { boxes: [], crops: [] }, env, fetchImpl: f });
  assert.equal(r.verdict, 'pass');
  assert.equal(f.calls.length, 0);
});
test('haiku pass stops there', async () => {
  const f = fakeFetch([{ text: pass }]);
  const r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: f });
  assert.equal(r.verdict, 'pass');
  assert.equal(f.calls.length, 1);
});
test('haiku fail escalates and terra can overturn it', async () => {
  const f = fakeFetch([{ text: fail }, { text: pass }]);
  const r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: f });
  assert.equal(r.verdict, 'pass');
  assert.match(f.calls[1], /openai/);
});
test('terra confirms a fail', async () => {
  const f = fakeFetch([{ text: fail }, { text: fail }]);
  const r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: f });
  assert.equal(r.verdict, 'fail');
});
test('terra outage keeps the fail; haiku outage goes to terra; both down is an error', async () => {
  let r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: fakeFetch([{ text: fail }, { status: 500 }]) });
  assert.equal(r.verdict, 'fail');
  r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: fakeFetch([{ status: 500 }, { text: pass }]) });
  assert.equal(r.verdict, 'pass');
  r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env, fetchImpl: fakeFetch([{ status: 500 }, { status: 500 }]) });
  assert.equal(r.verdict, 'error');
});
test('missing key is reported, not thrown past the gate', async () => {
  const r = await reviewScreen({ screenId: 's', before: Buffer.from('x'), diff: diff1, env: {}, fetchImpl: fakeFetch([]) });
  assert.equal(r.verdict, 'error');
});

test('compareDirs writes a report and fails a seeded regression (stubbed reviewer)', async () => {
  const browser = await launch();
  try {
    const d = await mkdtemp(join(tmpdir(), 'p4-'));
    await shots('base', join(d, 'a'), browser);
    await shots('regress', join(d, 'b'), browser);
    const report = await compareDirs({
      browser, config, beforeDir: join(d, 'a'), afterDir: join(d, 'b'), outDir: join(d, 'out'),
      env, fetchImpl: fakeFetch([{ text: fail }, { text: fail }]),
    });
    assert.equal(report.status, 'fail');
    assert.ok((await readFile(join(d, 'out/report.md'), 'utf8')).includes('FAIL'));
  } finally { await browser.close(); }
});

test('masking and freezing work on a page with a strict style CSP', async () => {
  const browser = await launch();
  try {
    const d = await mkdtemp(join(tmpdir(), 'p4-'));
    const s = await serve('base');
    s.server.removeAllListeners('request');
    s.server.on('request', (req, res) => {
      res.setHeader('content-type', 'text/html');
      res.setHeader('content-security-policy', "default-src 'self'; style-src 'self'");
      res.end('<!doctype html><body><span id="ts" style="color:red">12:00:00</span><p>hello</p></body>');
    });
    try { await captureScreens(browser, { screens: [{ id: 'csp', path: '/' }], noise: { maskSelectors: ['#ts'] } }, s.url, d); } finally { s.server.close(); }
    const page = await browser.newPage();
    // the masked span is hidden, so a page with different clock text diffs to nothing
    const a = await readFile(join(d, 'csp.png'));
    const d2 = await mkdtemp(join(tmpdir(), 'p4-'));
    const s2 = await serve('base');
    s2.server.removeAllListeners('request');
    s2.server.on('request', (req, res) => {
      res.setHeader('content-type', 'text/html');
      res.setHeader('content-security-policy', "default-src 'self'; style-src 'self'");
      res.end('<!doctype html><body><span id="ts" style="color:red">12:34:56</span><p>hello</p></body>');
    });
    try { await captureScreens(browser, { screens: [{ id: 'csp', path: '/' }], noise: { maskSelectors: ['#ts'] } }, s2.url, d2); } finally { s2.server.close(); }
    const diff = await diffPngs(page, a, await readFile(join(d2, 'csp.png')));
    assert.equal(diff.boxes.length, 0);
  } finally { await browser.close(); }
});
