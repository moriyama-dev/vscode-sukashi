import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { isSukashiListening, partsListing, startLocalApi } from '../../src/core/local-api';
import type { Snapshot } from '../../src/shared/protocol';
import { tempDir } from './helpers';

const SNAPSHOT: Snapshot = {
  version: 3,
  file: 'work/model.scad',
  path: '/m/work/model.scad',
  files: [],
  follow: true,
  pinned: false,
  status: 'ok',
  progress: null,
  error: null,
  messages: [],
  notes: [],
  stray: false,
  ms: 120,
  updatedAt: '2026-12-31T00:00:00.000Z',
  model: {
    file: 'work/model.scad',
    path: '/m/work/model.scad',
    parts: [
      { id: 'P1', name: 'base', color: '', hash: 'a'.repeat(40), triangles: 12 },
      { id: 'P9', name: 'sled', color: 'red', hash: 'b'.repeat(40), triangles: 40 },
    ],
  },
  marks: [
    {
      id: 'P9-1',
      part: 'sled',
      partId: 'P9',
      n: 1,
      point: [12.345, 0, 7.5],
      face: {
        kind: 'flat',
        area: 18.756,
        center: [12, 5, 7.25],
        min: [10, 0, 5],
        max: [14, 10, 9.5],
        normal: [0.7071, 0, 0.7071],
        triangles: 2,
      },
    },
    { id: 'P9-2', part: 'sled', partId: 'P9', n: 2, point: [1, 2, 3], face: null },
  ],
  engine: { kind: 'wasm', version: '2026.11' },
};

function request(
  port: number,
  method: string,
  route: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; type: string; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: options.headers }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text }),
      );
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

test('the parts listing has one line per part and per mark, with what each mark stands for', () => {
  assert.equal(partsListing(null), '\n');
  assert.equal(partsListing({ ...SNAPSHOT, model: null }), '\n');
  assert.deepEqual(partsListing(SNAPSHOT).split('\n'), [
    'work/model.scad',
    'P1\tbase',
    'P9\tsled',
    'P9-1\tsled\tP9-1: flat face of "sled" (P9). Normal [0.71, 0, 0.71]. Centre [12, 5, 7.25] mm. Extent x 10..14, y 0..10, z 5..9.5 mm. Area 18.76 mm². Marked at [12.35, 0, 7.5].',
    'P9-2\tsled\tP9-2: a mark on "sled" (P9) at [1, 2, 3]. The model changed and there is no face at that point any more.',
    '',
  ]);
});

test('the local API answers on this computer only, and only to requests meant for it', async () => {
  const { dir, remove } = await tempDir('api');
  const calls: string[] = [];
  let snapshot: Snapshot | null = null;
  const api = await startLocalApi({
    port: 0,
    version: '9.9.9',
    target: {
      snapshot: () => snapshot,
      openFile: (file) => {
        calls.push(`open ${file}`);
        snapshot = SNAPSHOT;
        return Promise.resolve();
      },
      follow: () => {
        calls.push('follow');
        return Promise.resolve();
      },
    },
  });
  try {
    const port = api.port;
    const ping = await request(port, 'GET', '/api/ping');
    assert.equal(ping.status, 200);
    assert.deepEqual(JSON.parse(ping.text), { app: 'sukashi', version: '9.9.9', pid: process.pid });
    assert.equal(await isSukashiListening(port), true);

    // Before anything is on screen, the state is an idle one, not an error.
    const idle = await request(port, 'GET', '/api/state');
    assert.equal((JSON.parse(idle.text) as Snapshot).status, 'idle');
    assert.equal((await request(port, 'GET', '/api/parts')).text, '\n');

    // Opening needs the header that a web page cannot send to another origin.
    const body = JSON.stringify({ path: dir });
    assert.equal((await request(port, 'POST', '/api/open', { body })).status, 403);
    assert.deepEqual(calls, []);
    const json = { 'X-Sukashi': '1' };
    // A folder: follow saved files. A file: show and hold it.
    assert.equal((await request(port, 'POST', '/api/open', { body, headers: json })).status, 200);
    const missing = await request(port, 'POST', '/api/open', {
      body: JSON.stringify({ path: `${dir}/nope.scad` }),
      headers: json,
    });
    assert.equal(missing.status, 400);
    assert.match((JSON.parse(missing.text) as { error: string }).error, /ENOENT/);
    assert.equal((await request(port, 'POST', '/api/open', { body: '{"path": 5}', headers: json })).status, 400);
    assert.equal((await request(port, 'POST', '/api/open', { body: '{nope', headers: json })).status, 400);
    assert.equal((await request(port, 'POST', '/api/state', { headers: json })).status, 404);
    const opened = await request(port, 'POST', '/api/open', {
      body: JSON.stringify({ path: process.execPath }),
      headers: json,
    });
    assert.deepEqual(JSON.parse(opened.text), {
      ok: true,
      file: 'work/model.scad',
      path: '/m/work/model.scad',
      status: 'ok',
      error: null,
    });
    assert.deepEqual(calls, ['follow', `open ${process.execPath}`]);

    const state = await request(port, 'GET', '/api/state');
    assert.match(state.type, /application\/json/);
    assert.deepEqual(JSON.parse(state.text), SNAPSHOT);
    const parts = await request(port, 'GET', '/api/parts');
    assert.match(parts.type, /text\/plain/);
    assert.equal(parts.text, partsListing(SNAPSHOT));

    // A page that points its own domain at this computer arrives with that domain as the host.
    assert.equal((await request(port, 'GET', '/api/state', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(port, 'GET', '/api/state', { headers: { Host: `localhost:${port}` } })).status, 200);
    assert.equal((await request(port, 'GET', '/api/nothing')).status, 404);
    assert.equal((await request(port, 'GET', '/')).status, 404);
    assert.equal((await request(port, 'DELETE', '/api/state')).status, 405);

    // The port is taken now: a second one says so instead of taking over.
    await assert.rejects(
      startLocalApi({
        port,
        version: '1',
        target: { snapshot: () => null, openFile: async () => {}, follow: async () => {} },
      }),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
  } finally {
    await api.close();
    await remove();
  }
  assert.equal(await isSukashiListening(api.port), false);
});
