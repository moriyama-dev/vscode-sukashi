import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openTimeStore } from '../../src/core/times';
import { estimate } from '../../src/shared/progress';
import type { Progress } from '../../src/shared/protocol';
import { tempDir } from './helpers';

const at = (values: Partial<Progress>): Progress => ({
  done: 0,
  total: 0,
  at: 0,
  elapsed: 0,
  expected: null,
  ...values,
});

test('a first build is judged by the parts that are done, once there are a few', () => {
  assert.deepEqual(estimate(at({}), 500), { fraction: null, left: null, late: false });
  assert.equal(estimate(at({ done: 1, total: 20, at: 1000 }), 1000).left, null, 'one part says too little');
  const half = estimate(at({ done: 10, total: 20, at: 4000 }), 5000);
  assert.deepEqual(half, { fraction: 0.5, left: 3000, late: false });
});

test('a model that was built before is judged by the time it took', () => {
  const now = estimate(at({ done: 1, total: 20, at: 1000, expected: 8000 }), 2000);
  assert.deepEqual(now, { fraction: 0.25, left: 6000, late: false });
  const over = estimate(at({ done: 19, total: 20, at: 1000, expected: 8000 }), 9000);
  assert.deepEqual(over, { fraction: 0.97, left: null, late: true });
});

test('build times are kept between windows, and a damaged file is ignored', async () => {
  const { dir, remove } = await tempDir('times');
  try {
    const store = openTimeStore(dir);
    assert.equal(await store.get('/a.scad'), null);
    await store.set('/a.scad', 1234.5);
    assert.equal(await openTimeStore(dir).get('/a.scad'), 1235);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(`${dir}/times.json`, '{"files": {"/a.scad": "soon"}}');
    assert.equal(await store.get('/a.scad'), null);
  } finally {
    await remove();
  }
});
