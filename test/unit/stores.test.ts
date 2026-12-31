import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { openIdStore } from '../../src/core/ids';
import { openMarkStore } from '../../src/core/marks';
import { tempDir } from './helpers';

test('part IDs stay with their names across edits and restarts', async () => {
  const { dir, remove } = await tempDir('ids');
  try {
    const first = await openIdStore(dir);
    assert.deepEqual(await first.assign('/m/a.scad', ['base', 'lid', 'pin']), ['P1', 'P2', 'P3']);
    // A part added in the middle and a part removed: nobody else moves.
    assert.deepEqual(await first.assign('/m/a.scad', ['base', 'clip', 'pin']), ['P1', 'P4', 'P3']);
    // Every file counts on its own.
    assert.deepEqual(await first.assign('/m/b.scad', ['pin']), ['P1']);
    await first.flush();

    const second = await openIdStore(dir);
    // A part that comes back gets its old number; a removed number is not reused.
    assert.deepEqual(await second.assign('/m/a.scad', ['lid', 'hook', 'base']), ['P2', 'P5', 'P1']);
    // Names that match object keys are ordinary names.
    assert.deepEqual(await second.assign('/m/c.scad', ['constructor', '__proto__']), ['P1', 'P2']);
    await second.flush();
  } finally {
    await remove();
  }
});

test('the IDs written by the browser version of Sukashi are taken over', async () => {
  const { dir, remove } = await tempDir('ids-old');
  try {
    await writeFile(
      `${dir}/part-ids.json`,
      JSON.stringify({ files: { '/m/a.scad': { next: 10, ids: { base: 1, sled: 9 } } } }),
    );
    const store = await openIdStore(dir);
    assert.deepEqual(await store.assign('/m/a.scad', ['sled', 'base', 'new']), ['P9', 'P1', 'P10']);
    await store.flush();
  } finally {
    await remove();
  }
});

test('two editor windows never give one number to two parts', async () => {
  const { dir, remove } = await tempDir('ids-two');
  try {
    const one = await openIdStore(dir);
    const two = await openIdStore(dir);
    assert.deepEqual(await one.assign('/m/a.scad', ['base', 'lid']), ['P1', 'P2']);
    await one.flush();
    // The other window was opened before that save. It reads the file again before it counts on.
    assert.deepEqual(await two.assign('/m/a.scad', ['base', 'hook']), ['P1', 'P3']);
    await two.flush();
    assert.deepEqual(await one.assign('/m/a.scad', ['hook', 'clip', 'lid']), ['P3', 'P4', 'P2']);
    await one.flush();
    const saved = JSON.parse(await readFile(one.file, 'utf8')) as { files: Record<string, { next: number }> };
    assert.equal(saved.files['/m/a.scad'].next, 5);
  } finally {
    await remove();
  }
});

test('a damaged ID file does not stop the preview', async () => {
  const { dir, remove } = await tempDir('ids-bad');
  try {
    await writeFile(`${dir}/part-ids.json`, '{ not json');
    const store = await openIdStore(dir);
    assert.deepEqual(await store.assign('/m/a.scad', ['base']), ['P1']);
  } finally {
    await remove();
  }
});

test('marks are kept per part, numbered per part, and a number is not used twice', async () => {
  const { dir, remove } = await tempDir('marks');
  try {
    const store = openMarkStore(dir);
    assert.deepEqual(await store.list('/m/a.scad'), []);
    assert.equal(await store.add('/m/a.scad', 'lid', [1, 2, 3], [0, 0, 1]), 1);
    assert.equal(await store.add('/m/a.scad', 'lid', [4, 5, 6], [0, 1, 0]), 2);
    assert.equal(await store.add('/m/a.scad', 'base', [7, 8, 9], [1, 0, 0]), 1);
    assert.equal(await store.add('/m/b.scad', 'lid', [0, 0, 0], [0, 0, 1]), 1);
    await store.remove('/m/a.scad', 'lid', 2);
    await store.remove('/m/a.scad', 'lid', 99); // not there: nothing happens
    assert.equal(await store.add('/m/a.scad', 'lid', [4, 5, 6], [0, 1, 0]), 3);
    assert.deepEqual(await store.list('/m/a.scad'), [
      { part: 'lid', n: 1, point: [1, 2, 3], normal: [0, 0, 1] },
      { part: 'base', n: 1, point: [7, 8, 9], normal: [1, 0, 0] },
      { part: 'lid', n: 3, point: [4, 5, 6], normal: [0, 1, 0] },
    ]);
    await store.flush();

    // Another window sees them, and counts on from the same number.
    const other = openMarkStore(dir);
    assert.equal((await other.list('/m/a.scad')).length, 3);
    assert.equal(await other.add('/m/a.scad', 'lid', [0, 0, 0], [0, 0, 1]), 4);
    assert.equal((await store.list('/m/a.scad')).length, 4);
    // A part called like an object key is an ordinary part.
    assert.equal(await store.add('/m/a.scad', '__proto__', [0, 0, 0], [0, 0, 1]), 1);
    assert.equal((await other.list('/m/a.scad')).filter((mark) => mark.part === '__proto__').length, 1);
  } finally {
    await remove();
  }
});

test('a damaged marks file counts as no marks', async () => {
  const { dir, remove } = await tempDir('marks-bad');
  try {
    await writeFile(`${dir}/marks.json`, '[1, 2');
    const store = openMarkStore(dir);
    assert.deepEqual(await store.list('/m/a.scad'), []);
    assert.equal(await store.add('/m/a.scad', 'lid', [1, 2, 3], [0, 0, 1]), 1);
  } finally {
    await remove();
  }
});
