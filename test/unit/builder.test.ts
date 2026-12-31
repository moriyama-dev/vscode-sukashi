import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parseEngineOutput, scadString, stlTriangleCount } from '../../src/core/builder';
import { parseProblems } from '../../src/core/problems';
import { build, HELPER, tempDir } from './helpers';

test('parseEngineOutput keeps part order and drops repeats', () => {
  const { parts, messages } = parseEngineOutput(
    [
      'ECHO: "@part|body|SteelBlue"',
      'ECHO: "@part|lid|"',
      'ECHO: "@part|body|SteelBlue"',
      'WARNING: something',
      'ECHO: 42',
      'noise',
    ].join('\n'),
  );
  assert.deepEqual(parts, [
    { name: 'body', color: 'SteelBlue' },
    { name: 'lid', color: '' },
  ]);
  assert.deepEqual(messages, ['WARNING: something', 'ECHO: 42']);
});

test('scadString escapes quotes and backslashes', () => {
  assert.equal(scadString('a"b\\c'), '"a\\"b\\\\c"');
});

test('stlTriangleCount checks the file length', () => {
  const good = Buffer.alloc(84 + 50 * 2);
  good.writeUInt32LE(2, 80);
  assert.equal(stlTriangleCount(good), 2);
  assert.equal(stlTriangleCount(good.subarray(0, 100)), -1);
});

let dir = '';
let remove: () => Promise<void> = () => Promise.resolve();
before(async () => {
  ({ dir, remove } = await tempDir('unit'));
});
after(() => remove());

test('each part() becomes one mesh, including names made in a loop', async () => {
  const result = await build(
    dir,
    'parts.scad',
    `${HELPER}
part("box", "red") cube(10);
for (i = [0:1]) part(str("pin", i), [0, 0.5, 1]) translate([20 + i * 10, 0, 0]) cylinder(h = 5, d = 4, $fn = 12);
part("日本語 \\"quoted\\"") translate([0, 20, 0]) sphere(3, $fn = 12);`,
  );
  assert.ok(result.ok, result.ok ? '' : result.error);
  assert.deepEqual(
    result.parts.map((part) => [part.name, part.color]),
    [
      ['box', 'red'],
      ['pin0', '[0, 0.5, 1]'],
      ['pin1', '[0, 0.5, 1]'],
      ['日本語 "quoted"', ''],
    ],
  );
  assert.equal(result.parts[0].triangles, 12);
  assert.match(result.parts[0].hash, /^[0-9a-f]{40}$/);
  assert.equal(result.stray, false);
});

test('a model without part() is shown as one piece', async () => {
  const result = await build(dir, 'plain.scad', 'cube(5); translate([10, 0, 0]) cube(5);');
  assert.ok(result.ok, result.ok ? '' : result.error);
  assert.deepEqual(
    result.parts.map((part) => part.name),
    ['plain'],
  );
  assert.equal(result.parts[0].triangles, 24);
});

test('geometry outside part() is reported', async () => {
  const result = await build(dir, 'stray.scad', `${HELPER}\npart("a") cube(5);\ntranslate([10, 0, 0]) cube(2);`);
  assert.ok(result.ok, result.ok ? '' : result.error);
  assert.equal(result.stray, true);
});

test('an empty part and a 2D part are skipped with a note that says which', async () => {
  const result = await build(
    dir,
    'empty.scad',
    `${HELPER}\npart("a") cube(5);\npart("nothing") if (false) cube(1);\npart("drawing") square(3);`,
  );
  assert.ok(result.ok, result.ok ? '' : result.error);
  assert.deepEqual(
    result.parts.map((part) => part.name),
    ['a'],
  );
  assert.deepEqual(result.notes, [
    { part: 'nothing', kind: 'empty' },
    { part: 'drawing', kind: 'flat' },
  ]);
});

test('text() is built with the fonts of this computer, on every system', async () => {
  const result = await build(dir, 'label.scad', 'linear_extrude(2) text("Sukashi", size = 10);');
  assert.ok(result.ok, result.ok ? '' : result.error);
  assert.ok(result.parts[0].triangles > 100, 'the letters have a shape');
});

test('a syntax error is returned as text with the line number, and becomes a problem on that line', async () => {
  const result = await build(dir, 'bad.scad', 'cube(1);\ncube([1, 2, 3);\n');
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.match(result.error, /line 2/);
  // By its last name: on Windows the engine spells the folder with forward slashes.
  assert.ok(!result.error.includes(path.basename(dir)), 'the folder is not repeated in the message');
  const problems = parseProblems(result.error, path.join(dir, 'bad.scad'), 'error');
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, path.join(dir, 'bad.scad'));
  assert.equal(problems[0].line, 2);
  assert.equal(problems[0].severity, 'error');
  assert.match(problems[0].message, /syntax error/);
});

test('a warning names its file and line, also inside a library in another folder', () => {
  const model = path.join(dir, 'model.scad');
  const problems = parseProblems(
    [
      "WARNING: Ignoring unknown variable 'x' in file lib/util.scad, line 3",
      "WARNING: Ignoring unknown module 'nope' in file model.scad, line 7",
      "TRACE: called by 'cube' in file model.scad, line 9",
      'ECHO: "a line without a place"',
      "WARNING: Ignoring unknown variable 'x' in file lib/util.scad, line 3",
    ].join('\n'),
    model,
    'warning',
  );
  assert.deepEqual(
    problems.map((problem) => [path.relative(dir, problem.file), problem.line, problem.severity]),
    [
      [path.join('lib', 'util.scad'), 3, 'warning'],
      ['model.scad', 7, 'warning'],
    ],
  );
  assert.equal(problems[0].message, "Ignoring unknown variable 'x'");
});

test('the warnings of a model that builds are kept as messages', async () => {
  const result = await build(dir, 'warn.scad', 'cube(5);\necho(undefined_thing);\n');
  assert.ok(result.ok, result.ok ? '' : result.error);
  const problems = parseProblems(result.messages.join('\n'), path.join(dir, 'warn.scad'), 'warning');
  assert.equal(problems.length, 1);
  assert.equal(problems[0].line, 2);
});
