// End-to-end test of the preview page: opens it in headless Chromium against
// the harness (the real session, bridge and page; only the editor is stood in
// for) and drives it with the mouse and the keyboard, like a person would.
// Screenshots go to test/e2e/out/ so the result can be looked at afterwards.

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..');
const outDir = path.join(here, 'out');
const { startHarness } = createRequire(import.meta.url)(path.join(repo, 'out', 'test', 'e2e', 'harness.js'));

const passed = [];
function ok(name) {
  passed.push(name);
  console.log(`  ok  ${name}`);
}

/** Chromium as Playwright installed it, or else any Chromium of Playwright's that is on this machine. */
async function launch() {
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  try {
    return await chromium.launch({ args });
  } catch (err) {
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
    const found = (existsSync(cache) ? readdirSync(cache) : [])
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
      .flatMap((name) => ['chrome-linux64', 'chrome-linux'].map((dir) => path.join(cache, name, dir, 'chrome')))
      .find((file) => existsSync(file));
    if (!found) {
      throw err;
    }
    console.log(`  (using ${found})`);
    return chromium.launch({ args, executablePath: found });
  }
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const work = await mkdtemp(path.join(os.tmpdir(), 'sukashi-e2e-'));
const model = path.join(work, 'enclosure.scad');
const example = path.join(repo, 'examples', 'enclosure.scad');
await copyFile(example, model);

const stateDir = await mkdtemp(path.join(os.tmpdir(), 'sukashi-e2e-state-'));
const saveDir = await mkdtemp(path.join(os.tmpdir(), 'sukashi-e2e-saved-'));
const harness = await startHarness({ root: work, stateDir, saveDir, repo });
const BASE = `http://127.0.0.1:${harness.port}`;
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(String(err)));
page.on('console', (msg) => {
  if (msg.type() === 'error') {
    pageErrors.push(msg.text());
  }
});

const api = (fn, arg) => page.evaluate(fn, arg);
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
const partState = async (name) => (await api(() => window.__sukashi.parts())).find((part) => part.name === name);
const state = () => harness.session.snapshot();
const text = (selector) => page.locator(selector).textContent();
async function waitForVersion(above) {
  await page.waitForFunction((n) => window.__sukashi && window.__sukashi.modelVersion > n, above, { timeout: 30000 });
  await page.waitForTimeout(150); // let the frame paint
  return api(() => window.__sukashi.modelVersion);
}
async function waitForText(selector, pattern) {
  await page.waitForFunction(
    ([sel, source]) => new RegExp(source, 's').test(document.querySelector(sel).textContent),
    [selector, pattern.source],
    { timeout: 30000 },
  );
}
async function waitFor(check, message) {
  const until = Date.now() + 30000;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    assert.ok(Date.now() < until, `timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
async function clickPart(name, modifier) {
  const point = await api((n) => window.__sukashi.findPickPoint(n), name);
  assert.ok(point, `no visible point found for part "${name}"`);
  if (modifier) {
    await page.keyboard.down(modifier);
  }
  await page.mouse.click(point.x, point.y);
  if (modifier) {
    await page.keyboard.up(modifier);
  }
  return point;
}
const marks = () => api(() => window.__sukashi.marks());
/** The status of a GET with hand-made headers (a browser does not let a page choose its Host). */
const rawStatus = (route, headers) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: harness.port, path: route, headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject);
  });

try {
  await page.goto(`${BASE}/?lang=ja`);
  // While the first model is calculated, a card in the middle says so, and how far it is.
  // It is read in one go, because it is gone as soon as the model is there.
  const reading = await page.waitForFunction(
    () => {
      const show = (selector) => document.querySelector(selector);
      if (show('#busy').hidden || !show('#busy-parts').textContent) {
        return null;
      }
      const card = show('#busy').getBoundingClientRect();
      const top = show('#topbar').getBoundingClientRect().bottom;
      const bottom = show('#bottombar').getBoundingClientRect().top;
      return {
        words: ['#busy-title', '#busy-parts', '#busy-left'].map((selector) => show(selector).textContent),
        x: card.x + card.width / 2 - window.innerWidth / 2,
        y: card.y + card.height / 2 - (top + bottom) / 2,
      };
    },
    null,
    { timeout: 30000, polling: 20 },
  );
  await shot('00-calculating');
  const { words, x, y } = await reading.jsonValue();
  assert.equal(words[0], '計算中…');
  assert.match(words[1], /^パーツ 9 個のうち \d 個が完了$/);
  assert.match(words[2], /秒経過|残り 約|もうすぐ/);
  assert.ok(Math.abs(x) < 2 && Math.abs(y) < 2, `in the middle of the model's area (${x}, ${y})`);
  let version = await waitForVersion(0);
  assert.equal(await page.locator('#busy').isVisible(), false);
  ok('a card in the middle shows how far the calculation is, and goes away');
  const names = (await api(() => window.__sukashi.parts())).map((part) => part.name);
  assert.deepEqual(names, [
    'case',
    'lid',
    'standoff1',
    'standoff2',
    'standoff3',
    'standoff4',
    'pcb',
    'battery',
    'button',
  ]);
  assert.equal(await page.locator('#parts li').count(), 9);
  assert.match(await text('#status'), /9 パーツ/);
  assert.match(await text('#dims'), /全体 70 × 50 × 32 mm/);
  await shot('01-loaded');
  ok('model loads with 9 parts and the overall size');

  // Every part has a short ID, in the list and for whoever edits the model.
  const ids = (await api(() => window.__sukashi.parts())).map((part) => part.id);
  assert.deepEqual(ids, ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9']);
  assert.equal(await text('#parts li[data-name="lid"] .pid'), 'P2');
  const listing = await (await page.request.get(`${BASE}/api/parts`)).text();
  assert.equal(listing.split('\n')[0], 'enclosure.scad');
  assert.ok(listing.includes('P2\tlid\n') && listing.includes('P9\tbutton\n'));
  await page.locator('#parts li[data-name="lid"] .pid').click();
  await waitForText('#modes', /コピーしました：P2 lid/);
  assert.equal(harness.copied(), 'P2 lid');
  assert.equal((await partState('lid')).selected, false);
  ok('each part has an ID that is listed, served as text and copied with one click');

  // Click selects, H hides, the inside becomes reachable.
  assert.equal(await api(() => window.__sukashi.findPickPoint('pcb')), null, 'pcb must start out covered');
  await clickPart('lid');
  assert.equal((await partState('lid')).selected, true);
  assert.match(await text('#dims'), /選択 P2 lid/);
  await shot('02-lid-selected');
  await page.keyboard.press('h');
  assert.equal((await partState('lid')).hidden, true);
  assert.ok(await api(() => window.__sukashi.findPickPoint('pcb')), 'pcb is reachable once the lid is hidden');
  await shot('03-lid-hidden');
  ok('click selects a part, H hides it, and the parts inside can then be clicked');

  // Rotate by dragging; a drag must not count as a click.
  const before = await api(() => window.__sukashi.camera());
  await page.mouse.move(800, 400);
  await page.mouse.down();
  await page.mouse.move(700, 330, { steps: 8 });
  await page.mouse.up();
  const after = await api(() => window.__sukashi.camera());
  assert.notDeepEqual(after.position, before.position);
  assert.equal((await api(() => window.__sukashi.parts())).filter((part) => part.selected).length, 0);
  await shot('04-rotated');
  ok('dragging rotates the view without selecting anything');

  // A drag that starts on a part turns the view around the grabbed point.
  const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const grab = await api(() => window.__sukashi.findPickPoint('case'));
  const grabbed = await api((at) => window.__sukashi.pointAt(at.x, at.y), grab);
  const targetBefore = (await api(() => window.__sukashi.camera())).target;
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + 110, grab.y + 70, { steps: 8 });
  assert.equal(await page.locator('#pivot').isVisible(), true);
  const marker = await page.locator('#pivot').boundingBox();
  assert.ok(
    near({ x: marker.x + marker.width / 2, y: marker.y + marker.height / 2 }, grab) < 2,
    'the marker sits on the grabbed point',
  );
  await shot('04b-turning-around-a-point');
  await page.mouse.up();
  assert.equal(await page.locator('#pivot').isVisible(), false);
  assert.ok(
    near(await api((point) => window.__sukashi.toScreen(point), grabbed), grab) < 1.5,
    'the grabbed point stays under the cursor',
  );
  assert.notDeepEqual((await api(() => window.__sukashi.camera())).target, targetBefore);
  assert.equal((await api(() => window.__sukashi.parts())).filter((part) => part.selected).length, 0);
  ok('a drag that starts on a part turns the view around the grabbed point');

  // A drag that starts on empty space turns the view around the middle of the model.
  const findEmpty = () =>
    api(() => {
      const spots = [
        [1180, 140],
        [1180, 700],
        [420, 700],
        [420, 140],
        [1240, 420],
        [640, 740],
      ];
      for (const [x, y] of spots) {
        if (document.elementFromPoint(x, y).id === 'view' && !window.__sukashi.pointAt(x, y)) {
          return { x, y };
        }
      }
      return null;
    });
  const empty = await findEmpty();
  assert.ok(empty, 'no empty corner found');
  const center = await api(() => window.__sukashi.visibleCenter());
  const centerBefore = await api((point) => window.__sukashi.toScreen(point), center);
  const positionBefore = (await api(() => window.__sukashi.camera())).position;
  await page.mouse.move(empty.x, empty.y);
  await page.mouse.down();
  await page.mouse.move(empty.x - 90, empty.y + 40, { steps: 8 });
  await page.mouse.up();
  assert.ok(
    near(await api((point) => window.__sukashi.toScreen(point), center), centerBefore) < 1.5,
    'the middle of the model stays put',
  );
  assert.notDeepEqual((await api(() => window.__sukashi.camera())).position, positionBefore);
  ok('a drag that starts on empty space turns the view around the middle of the model');

  // Double click on a part pins the centre of rotation there.
  const middle = { x: 640, y: 400 };
  const spot = await api(() => window.__sukashi.findPickPoint('case'));
  const spotPoint = await api((at) => window.__sukashi.pointAt(at.x, at.y), spot);
  assert.equal(await page.locator('#pin').isVisible(), false);
  assert.equal(await page.locator('#btn-unpin').isVisible(), false);
  await page.mouse.dblclick(spot.x, spot.y);
  assert.ok(near(await api((point) => window.__sukashi.toScreen(point), spotPoint), middle) < 1.5);
  const pin = await api(() => window.__sukashi.pin());
  const pinOff = Math.hypot(...pin.map((value, index) => value - spotPoint[index]));
  // The double click event carries whole pixels, so the pin can be a fraction of a pixel away.
  assert.ok(pinOff < 2, `the pin is the clicked point (off by ${pinOff})`);
  assert.ok(
    near(await api((point) => window.__sukashi.toScreen(point), pin), middle) < 0.01,
    'the pin is exactly in the middle',
  );
  await page.waitForFunction(() => !document.querySelector('#pin').hidden);
  const ring = await page.locator('#pin').boundingBox();
  assert.ok(
    near({ x: ring.x + ring.width / 2, y: ring.y + ring.height / 2 }, middle) < 2,
    'the ring sits on the pinned point',
  );
  assert.equal(await page.locator('#btn-unpin').isVisible(), true);
  assert.match(await text('#hint-turn'), /固定した点/);
  assert.equal((await api(() => window.__sukashi.parts())).filter((part) => part.selected).length, 0);
  await shot('04c-pinned-centre');
  ok('double click on a part brings that point to the middle and pins the centre there');

  // With a pin, every drag turns the view around it: from empty space and from another part.
  const pinScreen = async () => api((point) => window.__sukashi.toScreen(point), pin);
  for (const from of [await findEmpty(), await api(() => window.__sukashi.findPickPoint('pcb'))]) {
    assert.ok(from, 'no place to start the drag');
    const pinBefore = await pinScreen();
    const cameraBefore = (await api(() => window.__sukashi.camera())).position;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x - 120, from.y + 60, { steps: 8 });
    assert.equal(await page.locator('#pivot').isVisible(), false);
    await page.mouse.up();
    assert.ok(near(await pinScreen(), pinBefore) < 1.5, 'the pinned point stays put');
    assert.notDeepEqual((await api(() => window.__sukashi.camera())).position, cameraBefore);
    await page.waitForTimeout(50);
    const ringNow = await page.locator('#pin').boundingBox();
    assert.ok(near({ x: ringNow.x + ringNow.width / 2, y: ringNow.y + ringNow.height / 2 }, pinBefore) < 2);
  }
  // Fitting the view keeps the pin, and the ring follows the point.
  await page.keyboard.press('f');
  assert.deepEqual(await api(() => window.__sukashi.pin()), pin);
  await page.waitForTimeout(50);
  const ringFit = await page.locator('#pin').boundingBox();
  assert.ok(near({ x: ringFit.x + ringFit.width / 2, y: ringFit.y + ringFit.height / 2 }, await pinScreen()) < 2);
  await shot('04d-pinned-after-turning');
  ok('with a pin, drags from empty space and from another part turn the view around it');

  // Double click on empty space releases the pin without moving the view.
  const free = await findEmpty();
  assert.ok(free, 'no empty corner found');
  const cameraPinned = await api(() => window.__sukashi.camera());
  await page.mouse.dblclick(free.x, free.y);
  assert.equal(await api(() => window.__sukashi.pin()), null);
  assert.deepEqual(await api(() => window.__sukashi.camera()), cameraPinned);
  await page.waitForFunction(() => document.querySelector('#pin').hidden);
  assert.equal(await page.locator('#btn-unpin').isVisible(), false);
  assert.match(await text('#hint-turn'), /つかんだ点/);
  const regrab = await api(() => window.__sukashi.findPickPoint('pcb'));
  const regrabbed = await api((at) => window.__sukashi.pointAt(at.x, at.y), regrab);
  await page.mouse.move(regrab.x, regrab.y);
  await page.mouse.down();
  await page.mouse.move(regrab.x + 80, regrab.y - 50, { steps: 8 });
  assert.equal(await page.locator('#pivot').isVisible(), true);
  await page.mouse.up();
  assert.ok(near(await api((point) => window.__sukashi.toScreen(point), regrabbed), regrab) < 1.5);
  ok('double click on empty space releases the pin, and drags turn around the grabbed point again');

  // The button in the top row releases the pin too (for when the model fills the screen).
  const again = await api(() => window.__sukashi.findPickPoint('case'));
  await page.mouse.dblclick(again.x, again.y);
  const firstPin = await api(() => window.__sukashi.pin());
  assert.notEqual(firstPin, null);
  // A double click on another point moves the pin there.
  const other = await api(() => window.__sukashi.findPickPoint('pcb'));
  await page.mouse.dblclick(other.x, other.y);
  assert.notDeepEqual(await api(() => window.__sukashi.pin()), firstPin);
  assert.ok(near(await api(() => window.__sukashi.toScreen(window.__sukashi.pin())), middle) < 0.01);
  await page.locator('#btn-unpin').click();
  assert.equal(await api(() => window.__sukashi.pin()), null);
  assert.equal(await page.locator('#btn-unpin').isVisible(), false);
  await page.keyboard.press('f');
  ok('the button in the top row releases the pin');

  // T makes the selected part translucent; Esc puts everything back.
  await clickPart('case');
  await page.keyboard.press('t');
  assert.equal((await partState('case')).glass, true);
  await page.keyboard.press('Escape');
  assert.equal((await partState('case')).glass, false);
  assert.equal((await partState('lid')).hidden, false);
  ok('Esc puts every part back');

  await page.keyboard.press('z');
  assert.equal((await partState('lid')).hidden, true);
  assert.equal((await partState('case')).glass, true);
  await shot('05-case-translucent');
  ok('Z brings back the view from before Esc');

  await page.keyboard.press('Escape');
  // X: everything translucent.
  await page.keyboard.press('x');
  assert.ok((await api(() => window.__sukashi.parts())).every((part) => part.glass));
  await shot('06-xray');
  await page.keyboard.press('x');
  ok('X makes the whole model translucent and back');

  // I: isolate.
  await page.locator('#parts li[data-name="pcb"]').click();
  await page.keyboard.press('i');
  const isolated = await api(() => window.__sukashi.parts());
  assert.deepEqual(
    isolated.filter((part) => !part.hidden).map((part) => part.name),
    ['pcb'],
  );
  await shot('07-isolated');
  await page.keyboard.press('i');
  assert.ok((await api(() => window.__sukashi.parts())).every((part) => !part.hidden));
  ok('I shows only the selected part, and I again shows the rest');

  // C: section cut, moved with the arrow keys.
  await page.keyboard.press('Escape');
  await page.keyboard.press('0');
  await page.keyboard.press('c');
  await page.keyboard.press('c');
  assert.equal((await api(() => window.__sukashi.view())).cut.axis, 'y');
  assert.equal(await page.locator('#cutbar').isVisible(), true);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Shift+ArrowLeft');
  }
  assert.ok(Math.abs((await api(() => window.__sukashi.view())).cut.t - 0.25) < 1e-9);
  // The half nearer to the camera is the one removed, so the inside shows.
  assert.equal((await api(() => window.__sukashi.view())).cut.flip, true);
  assert.ok(await api(() => window.__sukashi.findPickPoint('pcb')), 'the cut exposes the pcb');
  await shot('08-cut-y');
  ok('C cuts the model open and the arrow keys move the cut');
  await page.keyboard.press('Escape');

  // ---- marks: a face of a part gets its own ID ----

  // M switches marking on; a click on a face then names that face.
  await page.keyboard.press('3'); // from above, so the click lands on the top of the lid
  const markTool = page.locator('#tools-parts [data-act="mark"]');
  assert.equal(await markTool.getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('m');
  assert.equal(await markTool.getAttribute('aria-pressed'), 'true');
  assert.match(await text('#modes'), /印を付ける面をクリック/);
  const lidSpot = await clickPart('lid');
  const firstMarks = await waitFor(async () => {
    const found = await marks();
    return found.length === 1 && found[0].colored ? found : null;
  }, 'the mark and its coloured face');
  const lidMark = firstMarks[0];
  assert.equal(lidMark.id, 'P2-1');
  assert.equal(lidMark.part, 'lid');
  assert.equal(lidMark.face.kind, 'flat');
  assert.deepEqual(
    lidMark.face.normal.map((value) => Math.round(value * 1000) / 1000),
    [0, 0, 1],
  );
  // The top of the lid: 70 × 50 mm with a 9 mm hole (drawn with 48 sides).
  assert.ok(Math.abs(lidMark.face.area - (3500 - 24 * 4.5 * 4.5 * Math.sin((2 * Math.PI) / 48))) < 0.05);
  assert.deepEqual(lidMark.face.min.slice(0, 2), [0, 0]);
  assert.deepEqual(lidMark.face.max, [70, 50, 30]);
  assert.ok(Math.abs(lidMark.point[2] - 30) < 1e-3, 'the mark is where the click landed');
  assert.equal((await partState('lid')).selected, false, 'marking does not select');
  await waitForText('#modes', /P2-1 の印を付けました/);
  // The ID hangs on the face and is listed under its part.
  const tag = page.locator('#tags .tag');
  assert.equal(await tag.count(), 1);
  assert.equal(await tag.textContent(), 'P2-1');
  const tagBox = await tag.boundingBox();
  assert.ok(Math.abs(tagBox.x + tagBox.width / 2 - lidSpot.x) < 2, 'the tag hangs over the clicked point');
  assert.ok(tagBox.y + tagBox.height <= lidSpot.y, 'the tag is above the clicked point');
  const row = page.locator('#parts li.mark[data-mark="P2-1"]');
  assert.equal(await row.count(), 1);
  assert.match(await row.textContent(), /平らな面・3436\.\d+ mm²/);
  assert.equal(
    await api(() => document.querySelector('#parts li.mark').previousElementSibling.dataset.name),
    'lid',
    'the mark is listed right under its part',
  );
  await shot('20-marked-face');
  ok('M then a click gives the face under the cursor an ID, colours it and lists it under its part');

  // The ID and what it stands for, ready to paste: in the page's language from the list,
  // in English from the local API.
  await row.locator('.pid').click();
  await waitForText('#modes', /コピーしました：P2-1/);
  assert.match(
    harness.copied(),
    /^P2-1：「lid」（P2）の平らな面。法線 \[0, 0, 1\]。.*範囲 x 0〜70、y 0〜50、z 30〜30 mm。面積 3436\.\d+ mm²。/,
  );
  const markListing = await (await page.request.get(`${BASE}/api/parts`)).text();
  const markLine = markListing.split('\n').find((line) => line.startsWith('P2-1\t'));
  assert.match(
    markLine,
    /^P2-1\tlid\tP2-1: flat face of "lid" \(P2\)\. Normal \[0, 0, 1\]\. Centre \[.*\] mm\. Extent x 0\.\.70, y 0\.\.50, z 30\.\.30 mm\. Area 3436\.\d+ mm²\. Marked at \[.*\]\.$/,
  );
  assert.ok(markListing.indexOf('P2\tlid\n') < markListing.indexOf('P2-1\t'), 'listed after its part');
  assert.deepEqual((await (await page.request.get(`${BASE}/api/state`)).json()).marks[0].id, 'P2-1');
  ok('pressing the ID copies a full description, and the local API serves the same in English');

  // Esc leaves marking without resetting the view; Alt+click marks without switching it on.
  await page.keyboard.press('Escape');
  assert.equal(await markTool.getAttribute('aria-pressed'), 'false');
  assert.equal(await api(() => window.__sukashi.markMode()), false);
  assert.equal((await marks()).length, 1, 'Esc left marking and did nothing else');
  await page.keyboard.press('0'); // from the side again: the case is under the lid when seen from above
  await clickPart('case', 'Alt');
  await waitFor(async () => (await marks()).length === 2, 'the second mark');
  assert.deepEqual((await marks()).map((mark) => mark.id).sort(), ['P1-1', 'P2-1']);
  assert.equal((await partState('case')).selected, false);
  // A click next to the model marks nothing and says why.
  const nowhere = await findEmpty();
  await page.keyboard.down('Alt');
  await page.mouse.click(nowhere.x, nowhere.y);
  await page.keyboard.up('Alt');
  await waitForText('#modes', /パーツの上をクリックしてください/);
  assert.equal((await marks()).length, 2);
  // Hiding a part hides its tag.
  await page.locator('#parts li[data-name="lid"] input').uncheck();
  await page.waitForFunction(() => document.querySelectorAll('#tags .tag:not([hidden])').length === 1);
  await page.locator('#parts li[data-name="lid"] input').check();
  await page.waitForFunction(() => document.querySelectorAll('#tags .tag:not([hidden])').length === 2);
  ok('Esc leaves marking, Alt+click marks directly, and a hidden part takes its tag with it');

  // A mark is removed with its × and its number is not used again.
  await page.locator('#parts li.mark[data-mark="P1-1"] .remove').click();
  await waitFor(async () => (await marks()).length === 1, 'the mark to go');
  assert.equal(await page.locator('#tags .tag').count(), 1);
  await clickPart('case', 'Alt');
  await waitFor(async () => (await marks()).length === 2, 'the new mark');
  assert.deepEqual((await marks()).map((mark) => mark.id).sort(), ['P1-2', 'P2-1']);
  await page.locator('#parts li.mark[data-mark="P1-2"] .remove').click();
  await waitFor(async () => (await marks()).length === 1, 'the mark to go');
  ok('a mark can be removed, and its number is never handed out again');

  await page.keyboard.press('0');
  await page.keyboard.press('f');

  // Checkbox and the per-part translucent button in the list.
  await page.locator('#parts li[data-name="lid"] input').uncheck();
  assert.equal((await partState('lid')).hidden, true);
  await page.locator('#parts li[data-name="case"] .glass').click();
  assert.equal((await partState('case')).glass, true);
  ok('the parts list hides and fades parts too');

  // The print list asks for the printer first. Without one the parts can still go as they are.
  await page.locator('#btn-print').click();
  assert.match(await text('#print-summary'), /先に、使っている 3D プリンターを選んでください/);
  assert.equal(await page.locator('#print-jobs > li').count(), 0);
  await shot('06b-print-no-printer');
  // Bambu Studio gets what is on screen: every shown part as a file of its own, the hidden one not.
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#print').isVisible(), false);
  await page.locator('#btn-bambu').click();
  assert.equal(await page.locator('#print').isVisible(), false);
  const shownParts = await waitFor(() => harness.handed().at(-1), 'the files for Bambu Studio');
  assert.equal(shownParts.length, 8);
  assert.equal(shownParts.includes(path.join(path.dirname(shownParts[0]), 'lid.stl')), false);
  assert.equal(shownParts.includes(path.join(path.dirname(shownParts[0]), 'case.stl')), true, 'a faded part is shown');
  assert.equal(path.basename(path.dirname(shownParts[0])), 'handed-enclosure');
  await waitForText(
    '#modes',
    /表示しているパーツ（8 個）を Bambu Studio に渡しました。隠している 1 個は渡していません。/,
  );
  ok('only the parts that are shown are handed to Bambu Studio');

  // With a printer, the parts are divided into jobs that fit it, and go out one after another.
  const printer = page.locator('#print .printer-box select');
  const jobs = page.locator('#print-jobs > li');
  const summary = (pattern) => waitForText('#print-summary', pattern);
  await page.locator('#btn-print').click();
  await printer.selectOption('a1');
  await summary(/^印刷ジョブ 1 件・パーツ \d+ 個・渡したジョブ 0 \/ 1$/);
  assert.match(await text('#print .printer-box .room'), /256 × 256 × 256 mm/);
  assert.equal(
    await jobs.first().locator('svg polygon').count(),
    await jobs.first().locator('.job-text ul li').count(),
  );
  assert.doesNotMatch(await jobs.first().locator('.job-text ul').textContent(), /lid/, 'the hidden part is not on it');
  await shot('06c-print-a1');
  await printer.selectOption('custom');
  await page.waitForSelector('#print .sizes input');
  for (const [index, size] of [
    [0, 110],
    [1, 90],
    [2, 90],
  ]) {
    // Without waiting for an answer in between: what was typed first must not be lost.
    await page.locator('#print .sizes input').nth(index).fill(String(size));
    await page.locator('#print .sizes input').nth(index).press('Tab');
  }
  await waitForText('#print .printer-box .room', /110 × 90 × 90 mm/);
  await summary(/^印刷ジョブ [2-9] 件/);
  const count = await jobs.count();
  const handedBefore = harness.handed().length;
  assert.equal(await page.locator('#print-jobs > li.next').getAttribute('data-job'), '1');
  await jobs.nth(0).locator('.job-open').click();
  await summary(new RegExp(`渡したジョブ 1 / ${count}$`));
  assert.equal(path.basename(harness.handed().at(-1)[0]), 'enclosure-1.3mf');
  assert.equal(harness.handed().length, handedBefore + 1);
  assert.equal(await page.locator('#print-jobs > li.next').getAttribute('data-job'), '2');
  assert.match(await jobs.nth(0).locator('.job-state').textContent(), /^渡しました/);
  await shot('06d-print-jobs');
  ok('the parts are divided into print jobs that fit the printer and go out one by one');

  // The list is still there after the page was loaded again, and says when the screen shows something else.
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#print').isVisible(), false);
  const loaded = await api(() => window.__sukashi.camera());
  await page.locator('#parts li[data-name="pcb"] input').uncheck();
  await page.locator('#btn-print').click();
  await summary(new RegExp(`渡したジョブ 1 / ${count}$`));
  assert.equal(await page.locator('#print-stale').isVisible(), true);
  await shot('06e-print-stale');
  await page.keyboard.press('h'); // the viewer's keys wait while the list is open
  await page.locator('#print-remake').click();
  await summary(/渡したジョブ 0 \/ \d+$/);
  assert.doesNotMatch(await text('#print-jobs'), /pcb/);
  await page.locator('#print-clear').click();
  await page.locator('#parts li[data-name="pcb"] input').check();
  assert.deepEqual(await api(() => window.__sukashi.camera()), loaded);
  ok('a list under way is kept until it is made again or deleted');

  // Edit the file: same page, same camera, same hidden parts, same pinned centre, same marks.
  const pinSpot = await api(() => window.__sukashi.findPickPoint('pcb'));
  await page.mouse.dblclick(pinSpot.x, pinSpot.y);
  const pinKept = await api(() => window.__sukashi.pin());
  assert.notEqual(pinKept, null);
  const cameraBefore = await api(() => window.__sukashi.camera());
  const source = await readFile(model, 'utf8');
  const withAntenna = source.replace(
    'cube([52, 42, 1.6]);',
    'cube([52, 42, 1.6]);\n\npart("antenna", "Gold") translate([60, 10, 4]) cylinder(h = 20, d = 3);',
  );
  await writeFile(model, withAntenna);
  version = await waitForVersion(version);
  const afterEdit = await api(() => window.__sukashi.parts());
  assert.ok(afterEdit.some((part) => part.name === 'antenna'));
  // The new part sits in the middle of the list, yet no other part changes its ID.
  assert.equal(afterEdit.find((part) => part.name === 'antenna').id, 'P10');
  assert.deepEqual(
    afterEdit.filter((part) => part.name !== 'antenna').map((part) => part.id),
    ids,
  );
  assert.notEqual(afterEdit.at(-1).name, 'antenna');
  assert.equal(afterEdit.find((part) => part.name === 'lid').hidden, true);
  assert.equal(afterEdit.find((part) => part.name === 'case').glass, true);
  assert.deepEqual(await api(() => window.__sukashi.camera()), cameraBefore);
  assert.deepEqual(await api(() => window.__sukashi.pin()), pinKept);
  assert.equal(page.url(), `${BASE}/?lang=ja`);
  const keptMark = (await marks())[0];
  assert.equal(keptMark.id, 'P2-1');
  assert.equal(keptMark.face.kind, 'flat', 'the lid did not change, so the mark is still on its face');
  await shot('09-after-edit');
  ok('saving the file updates the same page and keeps the camera, the hidden parts, the pinned centre and the marks');

  // When the marked face moves away, the mark is shown as lost. It is not quietly moved to another face.
  await page.locator('#parts li[data-name="lid"] input').check();
  await writeFile(model, withAntenna.replace('h = 28;', 'h = 31;'));
  version = await waitForVersion(version);
  const lost = (await marks())[0];
  assert.equal(lost.id, 'P2-1');
  assert.equal(lost.face, null);
  assert.equal(lost.colored, false);
  assert.equal(await page.locator('#parts li.mark.lost[data-mark="P2-1"]').count(), 1);
  assert.match(await text('#parts li.mark[data-mark="P2-1"]'), /外れた/);
  await page.waitForFunction(() => document.querySelectorAll('#tags .tag:not([hidden])').length === 0);
  const lostListing = await (await page.request.get(`${BASE}/api/parts`)).text();
  assert.match(
    lostListing,
    /P2-1\tlid\tP2-1: a mark on "lid" \(P2\) at \[.*\]\. The model changed and there is no face/,
  );
  await shot('21-mark-lost');
  // Putting the shape back brings the mark back.
  await writeFile(model, withAntenna);
  version = await waitForVersion(version);
  await waitFor(async () => (await marks())[0].colored, 'the mark to find its face again');
  assert.equal((await marks())[0].face.kind, 'flat');
  await page.locator('#parts li[data-name="lid"] input').uncheck();
  ok('a mark whose face moved away is shown as lost, and comes back with the face');

  // A syntax error keeps the last good model on screen.
  await writeFile(model, 'cube([1, 2, 3);\n');
  await page.waitForSelector('#error:not([hidden])', { timeout: 30000 });
  assert.match(await text('#error-text'), /line 1/);
  assert.match(await text('#error-title'), /モデルにエラーがあります/);
  assert.equal((await api(() => window.__sukashi.parts())).length, 10);
  await shot('10-error');
  ok('a broken file shows the error and keeps the last good model');

  // A second file: follow mode switches to it.
  await writeFile(path.join(work, 'second.scad'), 'cube([20, 10, 5]);\n');
  version = await waitForVersion(version);
  assert.deepEqual(
    (await api(() => window.__sukashi.parts())).map((part) => part.name),
    ['second'],
  );
  assert.equal(await page.locator('#error').isVisible(), false);
  assert.equal(await text('#file-name'), 'second.scad');
  // The pin and the marks belonged to the other model, so they are gone from the screen.
  assert.equal(await api(() => window.__sukashi.pin()), null);
  assert.equal(await page.locator('#pin').isVisible(), false);
  assert.equal(await page.locator('#btn-unpin').isVisible(), false);
  assert.equal((await marks()).length, 0);
  assert.equal(await page.locator('#tags .tag').count(), 0);
  await shot('11-second-file');
  ok('a newly saved file takes over the same page');

  // 3MF export of the whole model, and STL of one part.
  await page.locator('#btn-export').click();
  const threeMf = await waitFor(() => harness.saved().find((file) => file.endsWith('second.3mf')), 'the 3MF file');
  assert.equal((await readFile(threeMf)).subarray(0, 2).toString(), 'PK');
  await waitForText('#modes', /保存しました：.*second\.3mf/);
  assert.equal(await page.locator('#btn-export').isDisabled(), false);
  assert.equal(await page.locator('#btn-stl').isDisabled(), true, 'needs one selected part');
  await page.locator('#parts li[data-name="second"]').click();
  await page.locator('#btn-stl').click();
  const stl = await waitFor(() => harness.saved().find((file) => file.endsWith('second.stl')), 'the STL file');
  const stlBytes = await readFile(stl);
  assert.equal(stlBytes.length, 84 + stlBytes.readUInt32LE(80) * 50);
  assert.equal(stlBytes.readUInt32LE(80), 12, 'a box is twelve triangles');
  await page.keyboard.press('Escape');
  ok('the whole model is saved as 3MF and a selected part as STL');

  // A model that was calculated before: the card counts down the time that is left.
  const broken = await readFile(model, 'utf8');
  await copyFile(example, model);
  await waitFor(() => state().file === 'enclosure.scad' && state().status === 'ok', 'the mended model');
  await harness.session.settled();
  const recount = harness.session.show(path.join(work, 'enclosure.scad'));
  await page.waitForFunction(
    () =>
      !document.querySelector('#busy').hidden &&
      /^(残り 約 \d+ 秒|もうすぐ終わります…)$/.test(document.querySelector('#busy-left').textContent) &&
      Number(document.querySelector('#busy-bar').getAttribute('aria-valuenow')) > 0,
    null,
    { polling: 20 },
  );
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('11a-time-left');
  await page.emulateMedia({ colorScheme: 'light' });
  await recount;
  await writeFile(model, broken);
  await waitFor(() => state().status === 'error', 'the broken model again');
  await harness.session.settled();
  await harness.session.show(path.join(work, 'second.scad'));
  await waitForText('#file-name', /^second\.scad$/);
  await page.waitForSelector('#parts li[data-name="second"]');
  version = await api(() => window.__sukashi.modelVersion);
  ok('the time left is known from the last time');

  // The button for Bambu Studio: the page asks, and says so when the model was handed over.
  assert.equal(await text('#btn-bambu'), 'Bambu Studio で開く');
  const handovers = harness.handed().length;
  assert.equal(await text('#btn-print'), '印刷ジョブ');
  await page.locator('#btn-bambu').click();
  const handed = await waitFor(
    () => (harness.handed().length > handovers ? harness.handed().at(-1) : null),
    'the file for Bambu Studio',
  );
  assert.deepEqual(
    handed.map((file) => path.relative(path.dirname(path.dirname(file)), file)),
    [path.join('handed-second', 'second.stl')],
  );
  const handedBytes = await readFile(handed[0]);
  assert.equal(handedBytes.length, 84 + handedBytes.readUInt32LE(80) * 50);
  await waitForText('#modes', /^Bambu Studio に渡しました/);
  assert.equal(await page.locator('#btn-bambu').isDisabled(), false);
  await shot('11b-bambu-studio');
  // With nothing on screen and no list there is nothing to hand over, and the page says so.
  await page.locator('#btn-print').click();
  await waitForText('#print-summary', /^印刷ジョブ 1 件/);
  await page.locator('#print-clear').click();
  await page.locator('#parts li[data-name="second"] input').uncheck();
  await page.locator('#btn-print').click();
  await waitForText('#print-summary', /表示しているパーツがない/);
  await page.keyboard.press('Escape');
  await page.locator('#btn-bambu').click();
  await waitForText('#modes', /Bambu Studio で開くものがありません/);
  assert.equal(harness.handed().length, handovers + 1);
  assert.equal(await page.locator('#btn-bambu').isDisabled(), false);
  await page.locator('#parts li[data-name="second"] input').check();
  ok('a model that is one piece is handed to Bambu Studio too');

  // Other pages must not be able to drive the preview.
  const refused = await page.request.post(`${BASE}/api/open`, { data: { path: '/' } });
  assert.equal(refused.status(), 403);
  assert.equal(await rawStatus('/api/state', { Host: 'evil.example' }), 403);
  assert.equal(await rawStatus('/api/state', { Host: `localhost:${harness.port}` }), 200);
  ok('a POST without the custom header and a request under another host name are refused');

  // A tool asks for one file: it is shown and held, until somebody lets go of it.
  const opened = await page.request.post(`${BASE}/api/open`, {
    data: { path: model },
    headers: { 'X-Sukashi': '1' },
  });
  assert.equal(opened.status(), 200);
  // The file is still broken from the check above, and the answer says so.
  const openedBody = await opened.json();
  assert.equal(openedBody.file, 'enclosure.scad');
  assert.equal(openedBody.status, 'error');
  assert.match(openedBody.error, /line 1/);
  await copyFile(example, model);
  version = await waitForVersion(version);
  await waitForText('#status', /このファイルに固定中/);
  await writeFile(path.join(work, 'second.scad'), 'cube([21, 10, 5]);\n');
  await page.waitForTimeout(1200);
  assert.equal(state().file, 'enclosure.scad', 'another save does not take over a held file');
  await page.locator('#btn-settings').click();
  assert.equal(await page.locator('#follow').isDisabled(), true);
  assert.equal(await page.locator('#follow-pinned').isVisible(), true);
  await page.locator('#btn-follow-again').click();
  await page.waitForFunction(() => !document.querySelector('#follow').disabled);
  assert.equal(await page.locator('#follow-pinned').isVisible(), false);
  assert.equal(await page.locator('#follow').isChecked(), true);
  assert.equal(state().pinned, false);
  await page.locator('#settings-close').click();
  ok('a file opened through the local API is held on screen until it is let go');

  // A long file name in a narrow window: nothing is cut, the bar grows instead.
  const longRel = path.join(
    '2026-12-30-filament-holder-top-mount',
    'work',
    'assembly-compare-rear-and-front-v12-with-all-parts-sukashi.scad',
  );
  const longPart = 'bracket-left-with-a-name-that-does-not-fit-in-one-line-of-the-list';
  await mkdir(path.dirname(path.join(work, longRel)), { recursive: true });
  await writeFile(
    path.join(work, longRel),
    `module part(name, col) { echo(str("@part|", name, "|", is_undef(col) ? "" : col)); if (is_undef($only) || $only == name) children(); }\npart("${longPart}") cube(10);\npart("pin") translate([20, 0, 0]) cube(5);\n`,
  );
  version = await waitForVersion(version);
  await page.setViewportSize({ width: 560, height: 700 });
  await page.waitForTimeout(200);
  assert.equal(await text('#file-name'), longRel);
  const fits = (selector) =>
    api((sel) => {
      const el = document.querySelector(sel);
      const box = el.getBoundingClientRect();
      return (
        el.scrollWidth <= el.clientWidth + 1 &&
        box.left >= 0 &&
        box.right <= window.innerWidth &&
        getComputedStyle(el).textOverflow !== 'ellipsis'
      );
    }, selector);
  assert.ok(await fits('#file-name'), 'the file name is shown in full');
  assert.ok(await fits('#file-button'));
  assert.ok(await fits('#status'), 'the status text is shown in full');
  assert.ok(await fits(`#parts li[data-name="${longPart}"] .name`), 'a long part name wraps instead of being cut');
  const bar = await page.locator('#topbar').boundingBox();
  const panel = await page.locator('#panel').boundingBox();
  assert.ok(bar.height > 50, 'the bar grew to hold the wrapped name');
  assert.ok(panel.y >= bar.y + bar.height, 'the parts list moved below the taller bar');
  await shot('11b-long-name-narrow-window');
  ok('a long file name and a long part name are shown in full, even in a narrow window');

  // The absolute path of the file on screen, in one click.
  await page.locator('#btn-path').click();
  await waitFor(() => harness.copied() === path.join(work, longRel), 'the path to be copied');
  assert.match(await page.locator('#btn-path').getAttribute('title'), new RegExp(longRel.replace(/[.\\]/g, '\\$&')));
  ok('one click copies the absolute path of the file on screen');

  // The picker lists every file in full and switches to the one that is clicked.
  await page.locator('#file-button').click();
  assert.equal(await page.locator('#file-list').isVisible(), true);
  assert.deepEqual(
    (await page.locator('#file-list button').allTextContents()).sort(),
    ['enclosure.scad', longRel, 'second.scad'].sort(),
  );
  assert.ok(await fits('#file-list'), 'the open list stays inside the window');
  await shot('11c-file-list');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#file-list').isVisible(), false);
  assert.equal((await api(() => window.__sukashi.parts())).length, 2, 'Esc closed the list without resetting the view');
  await page.locator('#file-button').click();
  await page.locator('#file-list button[data-file="second.scad"]').click();
  version = await waitForVersion(version);
  assert.equal(await text('#file-name'), 'second.scad');
  assert.equal(await page.locator('#file-list').isVisible(), false);
  // Picking a file by hand is not a wish to stop following: the switch stays where it was.
  assert.equal(state().follow, true);
  await page.setViewportSize({ width: 1280, height: 800 });
  ok('the file list shows every name in full and switches the model');

  // Help overlay.
  await page.keyboard.press('?');
  assert.equal(await page.locator('#help').isVisible(), true);
  assert.match(await text('#help'), /P1-1、P1-2…/);
  await shot('12-help');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#help').isVisible(), false);
  ok('? opens the list of controls');

  // ---- the buttons that stand in for the keys, and the settings panel ----
  const direction = async () => {
    const cam = await api(() => window.__sukashi.camera());
    const d = cam.position.map((value, index) => value - cam.target[index]);
    const length = Math.hypot(...d);
    return d.map((value) => value / length);
  };
  const tool = (name) => page.locator(`#tools-parts [data-act="${name}"]`);

  await copyFile(example, model);
  version = await waitForVersion(version);
  assert.equal(await text('#file-name'), 'enclosure.scad');
  assert.equal((await api(() => window.__sukashi.parts())).length, 9);

  // The buttons and the mouse hints are there from the start.
  assert.equal(await page.locator('#topbar #follow').count(), 0);
  assert.equal(await page.locator('#tools-view').isVisible(), true);
  assert.equal(await page.locator('#tools-parts').isVisible(), true);
  assert.equal(await page.locator('#mouse-hints').isVisible(), true);
  assert.match(await text('#mouse-hints'), /左ドラッグ.*右ドラッグ.*ホイール/s);
  assert.deepEqual(await page.locator('#tools-view button kbd').allTextContents(), [
    'F',
    '0',
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
  ]);

  // View buttons do what the number keys do.
  await page.locator('#tools-view [data-view="3"]').click();
  assert.ok((await direction())[2] > 0.999, 'looking down from the top');
  await page.locator('#tools-view [data-view="2"]').click();
  assert.ok((await direction())[0] > 0.999, 'looking from the right');
  await page.locator('#tools-view [data-view="0"]').click();
  const iso = await direction();
  assert.ok(
    iso.every((value) => Math.abs(value) > 0.2),
    'back to the diagonal view',
  );
  await page.keyboard.press('1'); // the keys still work right after a button was pressed
  assert.ok((await direction())[1] < -0.999, 'the key 1 looks from the front');
  await page.locator('#tools-view [data-view="0"]').click();
  ok('the view buttons turn the camera like the number keys');

  // The page remembers the camera when it is loaded again (the editor reloads it when its tab comes back).
  await page.locator('#tools-view [data-view="2"]').click();
  await tool('reset').click();
  await page.waitForTimeout(700);
  const cameraKept = await api(() => window.__sukashi.camera());
  await page.reload();
  version = await waitForVersion(0);
  const cameraBack = await api(() => window.__sukashi.camera());
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(cameraBack.position[i] - cameraKept.position[i]) < 1e-6, 'the camera is where it was');
    assert.ok(Math.abs(cameraBack.target[i] - cameraKept.target[i]) < 1e-6);
  }
  // The mark on the lid was kept by the extension, not by the page.
  await waitFor(async () => (await marks()).length === 1 && (await marks())[0].colored, 'the mark after a reload');
  assert.equal((await marks())[0].id, 'P2-1');
  await page.locator('#tools-view [data-view="0"]').click();
  ok('after the page is loaded again, the camera and the marks are back');

  // Part buttons: greyed out until something is selected, then they act on the selection.
  assert.equal(await tool('hide').isDisabled(), true);
  assert.equal(await tool('glass').isDisabled(), true);
  assert.equal(await tool('undo').isDisabled(), true);
  await clickPart('lid');
  assert.equal(await tool('hide').isDisabled(), false);
  await tool('glass').click();
  assert.equal((await partState('lid')).glass, true);
  await tool('glass').click();
  assert.equal((await partState('lid')).glass, false);
  await tool('hide').click();
  assert.equal((await partState('lid')).hidden, true);
  assert.equal(await tool('undo').isDisabled(), false);
  await tool('undo').click();
  assert.equal((await partState('lid')).hidden, false);
  await tool('xray').click();
  assert.equal(await tool('xray').getAttribute('aria-pressed'), 'true');
  await tool('cut').click();
  assert.equal(await tool('cut').getAttribute('aria-pressed'), 'true');
  assert.match(await tool('cut').textContent(), /断面 X/);
  assert.equal(await page.locator('#cutbar').isVisible(), true);
  await tool('mark').click();
  assert.equal(await tool('mark').getAttribute('aria-pressed'), 'true');
  assert.equal(await api(() => window.__sukashi.markMode()), true);
  await shot('13-toolbar');
  await tool('mark').click();
  assert.equal(await api(() => window.__sukashi.markMode()), false);
  await tool('reset').click();
  assert.equal(await tool('xray').getAttribute('aria-pressed'), 'false');
  assert.equal(await tool('cut').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#cutbar').isVisible(), false);
  assert.equal(
    (await api(() => window.__sukashi.parts())).some((part) => part.selected || part.hidden || part.glass),
    false,
  );
  ok('the part buttons hide, fade, cut, mark and restore, and show what is switched on');

  // Settings: the hints can be switched off one by one, and the choice is kept.
  await page.locator('#btn-settings').click();
  assert.equal(await page.locator('#settings').isVisible(), true);
  assert.equal(await page.locator('#follow').isChecked(), true, 'following is on unless someone turned it off');
  assert.equal(await page.locator('#follow').isEnabled(), true);
  await shot('14-settings');
  await page.keyboard.press('h'); // viewer keys wait while the panel is open
  assert.equal(
    (await api(() => window.__sukashi.parts())).some((part) => part.hidden),
    false,
  );
  const tall = (await page.locator('#topbar').boundingBox()).height;
  await page.locator('#show-views').uncheck();
  assert.equal(await page.locator('#tools-view').isVisible(), false);
  assert.equal(await page.locator('#tools-parts').isVisible(), true);
  await page.locator('#show-actions').uncheck();
  assert.equal(await page.locator('#toolbar').isVisible(), false);
  await page.locator('#show-mouse').uncheck();
  assert.equal(await page.locator('#mouse-hints').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#settings').isVisible(), false);
  await page.waitForTimeout(150);
  const short = (await page.locator('#topbar').boundingBox()).height;
  assert.ok(short < tall, 'the bar shrinks when the buttons are switched off');
  const panelTop = (await page.locator('#panel').boundingBox()).y;
  assert.ok(Math.abs(panelTop - short) < 12, 'the parts list follows the shorter bar');
  await page.locator('#view').focus();
  await page.keyboard.press('3'); // the keys do not depend on the buttons
  assert.ok((await direction())[2] > 0.999);
  await shot('15-hints-off');
  await page.waitForTimeout(300); // the choice travels to the host before the page goes away
  await page.reload();
  version = await waitForVersion(0);
  assert.equal(await page.locator('#toolbar').isVisible(), false, 'still off after a reload');
  assert.equal(await page.locator('#mouse-hints').isVisible(), false);
  await page.locator('#btn-settings').click();
  assert.equal(await page.locator('#show-views').isChecked(), false);
  await page.locator('#show-views').check();
  await page.locator('#show-actions').check();
  await page.locator('#show-mouse').check();
  assert.equal(await page.locator('#tools-view').isVisible(), true);
  assert.equal(await page.locator('#tools-parts').isVisible(), true);
  assert.equal(await page.locator('#mouse-hints').isVisible(), true);
  ok('each hint can be switched off in the settings and stays off after a reload');

  // Following, switched off in the settings: the model on screen stays, whatever else is saved.
  await page.locator('#follow').uncheck();
  await waitForText('#status', /「変更を追う」はオフ/);
  assert.equal(state().follow, false);
  await page.locator('#settings-close').click();
  await writeFile(path.join(work, 'third.scad'), 'sphere(4);\n');
  await page.waitForTimeout(1500);
  assert.equal(state().file, 'enclosure.scad');
  assert.equal(await text('#file-name'), 'enclosure.scad');
  // The file on screen is still rebuilt when it is the one that changes.
  await writeFile(model, (await readFile(model, 'utf8')) + '\npart("extra") translate([0, 0, 40]) cube(2);\n');
  version = await waitForVersion(version);
  assert.equal(state().file, 'enclosure.scad');
  assert.equal((await api(() => window.__sukashi.parts())).length, 10);
  // Back on: the next save takes over again.
  await page.locator('#btn-settings').click();
  await page.locator('#follow').check();
  await page.locator('#settings-close').click();
  await waitFor(() => state().follow === true, 'following to be on again');
  await writeFile(path.join(work, 'third.scad'), 'sphere(5);\n');
  await waitForVersion(version);
  assert.equal(await text('#file-name'), 'third.scad');
  assert.doesNotMatch(await text('#status'), /変更を追う/);
  ok('with following off the model on screen stays; with it on, the last saved file takes over');

  // Narrow window: the buttons wrap, nothing is pushed out of the window.
  await page.setViewportSize({ width: 560, height: 700 });
  await page.waitForTimeout(200);
  for (const selector of ['#toolbar', '#tools-view', '#tools-parts', '#mouse-hints', '#btn-settings', '#panel']) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 560 + 1, `${selector} stays inside a narrow window`);
  }
  const narrowBar = await page.locator('#topbar').boundingBox();
  const narrowPanel = await page.locator('#panel').boundingBox();
  assert.ok(narrowPanel.y >= narrowBar.y + narrowBar.height - 1);
  await shot('16-narrow-toolbar');
  await page.setViewportSize({ width: 1280, height: 800 });
  ok('the buttons and hints wrap inside a narrow window');

  // Dark: the page follows the colour scheme (inside the editor, the editor's theme).
  const background = () => api(() => getComputedStyle(document.body).backgroundColor);
  const light = await background();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.body.classList.contains('theme-dark'));
  assert.notEqual(await background(), light);
  await page.waitForTimeout(150);
  await shot('17-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  ok('the page turns dark with the colour scheme');

  // English: every text has an English version and no key shows through.
  const english = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  english.on('pageerror', (err) => pageErrors.push(String(err)));
  await english.goto(`${BASE}/?lang=en`);
  await english.waitForFunction(() => window.__sukashi && window.__sukashi.modelVersion > 0, null, { timeout: 30000 });
  assert.match(await english.locator('#status').textContent(), /^Updated \d{1,2}:\d\d:\d\d \(\d+\.\d s\) · parts: 1$/);
  assert.match(
    await english.locator('#dims').textContent(),
    /^Whole model [\d.]+ × [\d.]+ × [\d.]+ mm \(grid 10 mm\)$/,
  );
  assert.match(
    await english.locator('#tools-parts').textContent(),
    /Hide.*Translucent.*Only this.*Section.*Mark a face/s,
  );
  const leaked = await english.evaluate(() =>
    [...document.querySelectorAll('[data-l]')]
      .filter((el) => el.textContent === el.dataset.l || el.textContent === '')
      .map((el) => el.dataset.l),
  );
  assert.deepEqual(leaked, [], 'a text is missing');
  await english.keyboard.press('?');
  await english.screenshot({ path: path.join(outDir, '18-english-help.png') });
  await english.close();
  ok('the page is complete in English');

  // The window button asks the editor to move the page, and shows where the page is now.
  assert.equal(await page.locator('#btn-window').getAttribute('title'), '新しいウィンドウへ移動');
  await page.locator('#btn-window').click();
  await waitFor(() => harness.moves().length === 1, 'the request to move');
  await page.waitForFunction(() => document.body.classList.contains('floating'));
  assert.equal(await page.locator('#btn-window').getAttribute('title'), 'メインウィンドウへ戻す');
  assert.equal(await page.locator('#btn-window').getAttribute('aria-label'), 'メインウィンドウへ戻す');
  await shot('19-window-button');
  await page.locator('#btn-window').click();
  await page.waitForFunction(() => !document.body.classList.contains('floating'));
  assert.deepEqual(harness.moves(), ['newWindow', 'mainWindow']);
  ok('the window button moves the page out and back');

  // The viewer of one file: no list of files, and nothing about following in the settings.
  const single = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  single.on('pageerror', (err) => pageErrors.push(String(err)));
  await single.goto(`${BASE}/?lang=ja&fixed=1`);
  await single.waitForFunction(() => window.__sukashi && window.__sukashi.modelVersion > 0, null, { timeout: 30000 });
  assert.equal(await single.locator('#filebox').isVisible(), false);
  assert.equal(await single.locator('#btn-path').isVisible(), true);
  assert.doesNotMatch(await single.locator('#status').textContent(), /固定中|変更を追う/);
  await single.locator('#btn-settings').click();
  assert.equal(await single.locator('#follow').isVisible(), false);
  assert.equal(await single.locator('#show-views').isVisible(), true);
  await single.screenshot({ path: path.join(outDir, '19b-one-file.png') });
  await single.close();
  ok('the viewer of one file has no file list and no following');

  assert.deepEqual(pageErrors, [], 'the page logged errors');
  console.log(`\n${passed.length} checks passed. Screenshots: ${outDir}`);
} catch (err) {
  await shot('failure').catch(() => {});
  console.error(`\nFAILED after ${passed.length} checks:\n${err.stack || err}`);
  if (pageErrors.length) {
    console.error(`Page errors:\n${pageErrors.join('\n')}`);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  await harness.close();
  await rm(work, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
  await rm(saveDir, { recursive: true, force: true });
}
