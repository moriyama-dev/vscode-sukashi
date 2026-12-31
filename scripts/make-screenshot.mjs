// Makes the pictures the READMEs show: images/screenshot.png and images/screenshot.ja.png.
// Needs "npm run build" and "npm run build:tests" first, and a Chromium that Playwright can start.

import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { startHarness } = createRequire(import.meta.url)(path.join(repo, 'out', 'test', 'e2e', 'harness.js'));

const work = await mkdtemp(path.join(os.tmpdir(), 'sukashi-shot-'));
await copyFile(path.join(repo, 'examples', 'enclosure.scad'), path.join(work, 'enclosure.scad'));
const harness = await startHarness({ root: work, stateDir: path.join(work, '.state'), saveDir: work, repo });
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
try {
  for (const [lang, name] of [
    ['en', 'screenshot.png'],
    ['ja', 'screenshot.ja.png'],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1180, height: 720 }, deviceScaleFactor: 2 });
    await page.goto(`http://127.0.0.1:${harness.port}/?lang=${lang}`);
    await page.waitForFunction(() => window.__sukashi && window.__sukashi.modelVersion > 0);
    const click = async (part, modifier) => {
      const at = await page.evaluate((n) => window.__sukashi.findPickPoint(n), part);
      if (modifier) {
        await page.keyboard.down(modifier);
      }
      await page.mouse.click(at.x, at.y);
      if (modifier) {
        await page.keyboard.up(modifier);
      }
    };
    // One mark on the lid (made once: the second language finds it there), a translucent case, the lid see-through too.
    if ((await page.evaluate(() => window.__sukashi.marks())).length === 0) {
      await page.keyboard.press('3');
      await click('lid', 'Alt');
      await page.waitForFunction(() => window.__sukashi.marks().some((mark) => mark.colored));
    }
    await page.keyboard.press('0');
    // The view of a model is remembered, so the second language starts where the first one ended.
    for (const name of ['case', 'lid']) {
      const part = (await page.evaluate(() => window.__sukashi.parts())).find((entry) => entry.name === name);
      if (!part.glass) {
        await page.locator(`#parts li[data-name="${name}"] .glass`).click();
      }
    }
    if (!(await page.evaluate(() => window.__sukashi.parts())).find((entry) => entry.name === 'pcb').selected) {
      await page.locator('#parts li[data-name="pcb"]').click();
    }
    // A little smaller and to the right, clear of the parts list.
    await page.mouse.move(640, 400);
    await page.mouse.wheel(0, 240);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(760, 430, { steps: 6 });
    await page.mouse.up({ button: 'right' });
    await page.waitForFunction(() => window.__sukashi.marks().every((mark) => mark.colored));
    await page.mouse.move(700, 690);
    await page.waitForTimeout(3000); // the note about the new mark has gone by then
    await page.screenshot({ path: path.join(repo, 'images', name) });
    await page.close();
  }
} finally {
  await browser.close();
  await harness.close();
  await rm(work, { recursive: true, force: true });
}
