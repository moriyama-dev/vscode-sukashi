import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { renderPage, viewerStrings } from '../../src/core/page';
import {
  DEFAULT_UI,
  describeMark,
  fill,
  formatNumber,
  formatVec,
  markId,
  type MarkInfo,
} from '../../src/shared/protocol';
import { parsePrintSettings } from '../../src/shared/printers';
import { STRINGS } from '../../src/shared/strings';
import { REPO } from './helpers';

const read = (...parts: string[]): string => readFileSync(path.join(REPO, ...parts), 'utf8');
const json = (...parts: string[]): Record<string, unknown> => JSON.parse(read(...parts)) as Record<string, unknown>;
const placeholders = (text: string): string[] => [...new Set(text.match(/\{\d+\}/g) ?? [])].sort();

const japanese = json('l10n', 'bundle.l10n.ja.json') as Record<string, string>;

/** Every text the extension itself shows: the first argument of each vscode.l10n.t(...). */
function hostTexts(): string[] {
  const found: string[] = [];
  const files = ['src/extension.ts', ...readdirSync(path.join(REPO, 'src', 'host')).map((name) => `src/host/${name}`)];
  for (const file of files) {
    const source = read(file);
    const calls = source.split('vscode.l10n.t(').slice(1);
    for (const call of calls) {
      const literal = /^\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/.exec(call);
      if (!literal) {
        // The one place that passes a variable: the page's texts, which are checked below.
        assert.match(call, /^english\)/, `${file}: vscode.l10n.t() needs a literal text`);
        continue;
      }
      found.push((literal[1] ?? literal[2]).replace(/\\(.)/g, '$1'));
    }
  }
  return found;
}

test('every text key used in the page exists', () => {
  const sources = [read('src', 'viewer', 'body.html'), read('src', 'viewer', 'main.ts')];
  const used = new Set<string>();
  for (const match of sources[0].matchAll(/data-l(?:-title|-aria)?="([^"]+)"/g)) {
    used.add(match[1]);
  }
  for (const match of sources[1].matchAll(/\bt\(\s*'([^']+)'/g)) {
    used.add(match[1]);
  }
  for (const match of sources[1].matchAll(/'((?:mark|describe|mouse|error|hint|note)\.[a-z.0-9]+)'/g)) {
    used.add(match[1]);
  }
  assert.ok(used.size > 120, `only ${used.size} keys found: the patterns of this test are out of date`);
  const missing = [...used].filter((key) => !(key in STRINGS));
  assert.deepEqual(missing, []);
  const unused = Object.keys(STRINGS).filter((key) => !used.has(key));
  assert.deepEqual(unused, [], 'texts that nothing shows');
});

test('every text has a Japanese version with the same placeholders', () => {
  const english = [...new Set([...Object.values(STRINGS), ...hostTexts()])];
  assert.deepEqual(
    english.filter((text) => !(text in japanese)),
    [],
    'texts without a Japanese version',
  );
  assert.deepEqual(
    Object.keys(japanese).filter((text) => !english.includes(text)),
    [],
    'Japanese texts that nothing uses',
  );
  for (const text of english) {
    assert.deepEqual(placeholders(japanese[text]), placeholders(text), `placeholders of "${text}"`);
    assert.notEqual(japanese[text].trim(), '', `"${text}" is empty in Japanese`);
  }
});

test('the manifest has every text it refers to, in both languages', () => {
  const manifest = read('package.json');
  const referred = [...new Set([...manifest.matchAll(/"%([^%"]+)%"/g)].map((match) => match[1]))].sort();
  const english = json('package.nls.json');
  const ja = json('package.nls.ja.json');
  assert.deepEqual(Object.keys(english).sort(), referred);
  assert.deepEqual(Object.keys(ja).sort(), referred);
  for (const key of referred) {
    assert.equal(typeof english[key], 'string');
    assert.notEqual(String(ja[key]).trim(), '');
    assert.deepEqual(
      (String(ja[key]).match(/`[^`]+`/g) ?? []).sort(),
      (String(english[key]).match(/`[^`]+`/g) ?? []).sort(),
      `the code words of ${key}`,
    );
  }
});

test('the page is one document with its texts handed over, and nothing in it can break out', () => {
  const strings = viewerStrings((english) => japanese[english] ?? english);
  assert.equal(strings['act.hide'], '隠す');
  assert.equal(Object.keys(strings).length, Object.keys(STRINGS).length);
  const page = renderPage({
    scriptSrc: 'https://x.example/viewer.js?a=1&b="2"',
    styleSrc: 'viewer.css',
    boot: { strings: { evil: '"><script>alert(1)</script>' }, ui: DEFAULT_UI, print: parsePrintSettings(null) },
    lang: 'ja',
    csp: "default-src 'none'",
    nonce: 'abc123',
  });
  assert.match(page, /^<!doctype html>\n<html lang="ja">/);
  assert.ok(!page.includes('<script>alert(1)</script>'));
  assert.equal(page.match(/<script/g)?.length, 1);
  assert.match(page, /<script nonce="abc123" src="https:\/\/x\.example\/viewer\.js\?a=1&#38;b=&#34;2&#34;"><\/script>/);
  assert.match(page, /<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;">/);
  assert.match(page, /<canvas id="view"/);
});

test('numbers are written short, and a mark is described in one sentence', () => {
  assert.equal(formatNumber(12.5), '12.5');
  assert.equal(formatNumber(40), '40');
  assert.equal(formatNumber(0.7071), '0.71');
  assert.equal(formatNumber(-0.001), '0');
  assert.equal(formatVec([1, -2.345, 0]), '[1, -2.35, 0]');
  assert.equal(markId('P9', 2), 'P9-2');
  assert.equal(fill('{0} and {1}, {0} again, {7} stays', ['a', 2]), 'a and 2, a again, {7} stays');
  const mark: MarkInfo = {
    id: 'P9-1',
    part: 'sled',
    partId: 'P9',
    n: 1,
    point: [1, 2, 3],
    face: {
      kind: 'curved',
      area: 10,
      center: [0, 0, 0],
      min: [-1, -1, -1],
      max: [1, 1, 1],
      normal: [0, 0, 1],
      triangles: 8,
    },
  };
  assert.equal(
    describeMark(mark),
    'P9-1: curved surface of "sled" (P9). Average normal [0, 0, 1]. Centre [0, 0, 0] mm. Extent x -1..1, y -1..1, z -1..1 mm. Area 10 mm². Marked at [1, 2, 3].',
  );
  assert.equal(
    describeMark(mark, { flat: '', curved: japanese[STRINGS['describe.curved']], lost: '' }),
    'P9-1：「sled」（P9）の曲面。平均の法線 [0, 0, 1]。中心 [0, 0, 0] mm。範囲 x -1〜1、y -1〜1、z -1〜1 mm。面積 10 mm²。印の位置 [1, 2, 3]。',
  );
});
