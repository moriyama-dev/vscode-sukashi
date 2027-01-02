import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { Bridge, type BridgeServices, partFileNames, safeFileName } from '../../src/core/bridge';
import { buildTopology, parseStl, triangleNormal } from '../../src/core/faces';
import { FolderSource, isIgnored, scanScadFiles } from '../../src/core/folder-source';
import { openIdStore } from '../../src/core/ids';
import { openMarkStore } from '../../src/core/marks';
import { openTimeStore } from '../../src/core/times';
import { openPrintLists } from '../../src/core/print-list';
import { Session } from '../../src/core/session';
import { DEFAULT_SIZE, type PrintSettings } from '../../src/shared/printers';
import type { HostMessage, Progress, SavedView, Snapshot } from '../../src/shared/protocol';
import { engine, HELPER, tempDir, until } from './helpers';

let dir = '';
let stateDir = '';
let session: Session;
const cleanup: (() => Promise<void>)[] = [];

const file = (name: string): string => path.join(dir, name);
/** Waits for the session to show the given file, built. */
const shown = (name: string, check: (state: Snapshot) => boolean = () => true): Promise<Snapshot> =>
  until(() => {
    const state = session.snapshot();
    return state.file === name && state.status !== 'building' && check(state) ? state : null;
  }, `${name} on screen`);

before(async () => {
  const models = await tempDir('session');
  const state = await tempDir('session-state');
  cleanup.push(models.remove, state.remove);
  dir = models.dir;
  stateDir = state.dir;
  await writeFile(file('old.scad'), 'cube(3);\n');
  const past = new Date(Date.now() - 60000);
  await utimes(file('old.scad'), past, past);
  await writeFile(
    file('box.scad'),
    `${HELPER}\npart("base") cube([10, 10, 4]);\npart("lid") translate([0, 0, 4]) cube([10, 10, 2]);\n`,
  );
  await mkdir(file('.hidden'));
  await writeFile(file('.hidden/secret.scad'), 'cube(1);\n');
  session = await Session.create({
    engine: await engine(),
    ids: await openIdStore(stateDir),
    marks: openMarkStore(stateDir),
    times: openTimeStore(stateDir),
    source: new FolderSource(dir),
    follow: true,
  });
});
after(async () => {
  await session.dispose();
  for (const remove of cleanup) {
    await remove();
  }
});

test('the files of a folder are listed newest first, without hidden folders', async () => {
  const files = await scanScadFiles(dir);
  assert.deepEqual(
    files.map((entry) => entry.label),
    ['box.scad', 'old.scad'],
  );
  assert.equal(isIgnored(dir, file('.hidden/secret.scad')), true);
  assert.equal(isIgnored(dir, file('node_modules/x/y.scad')), true);
  assert.equal(isIgnored(dir, file('sub/model.scad')), false);
});

test('a new session is idle; looking at the folder shows the model that was saved last', async () => {
  assert.equal(session.snapshot().status, 'idle');
  assert.equal(session.snapshot().model, null);
  await session.reload();
  const state = session.snapshot();
  assert.equal(state.status, 'ok');
  assert.equal(state.file, 'box.scad');
  assert.equal(state.path, file('box.scad'));
  assert.deepEqual(
    state.model?.parts.map((part) => [part.id, part.name]),
    [
      ['P1', 'base'],
      ['P2', 'lid'],
    ],
  );
  assert.equal(state.follow, true);
  assert.equal(state.pinned, false);
  assert.equal(state.engine.kind, 'wasm');
  assert.match(state.engine.version, /^\d{4}\./);
  assert.ok(existsSync(session.meshFile(state.model?.parts[0].hash ?? '') ?? ''));
  assert.equal(session.meshFile('../../etc/passwd'), null);
});

test('a saved file takes over while following is on, and not while it is off', async () => {
  await writeFile(file('next.scad'), 'cube(7);\n');
  // The name changes before the build starts, so wait for the model of this file.
  const state = await shown('next.scad', (now) => now.model?.parts[0]?.name === 'next');
  assert.deepEqual(
    state.model?.parts.map((part) => part.name),
    ['next'],
  );
  assert.deepEqual(
    state.files.map((entry) => entry.label),
    ['next.scad', 'box.scad', 'old.scad'],
  );

  session.setFollow(false);
  assert.equal(session.snapshot().follow, false);
  await writeFile(file('ignored.scad'), 'cube(8);\n');
  await until(
    () => session.snapshot().files.some((entry) => entry.label === 'ignored.scad'),
    'the new file in the list',
  );
  await session.settled();
  assert.equal(session.snapshot().file, 'next.scad');
  // The file on screen is still rebuilt when it changes.
  await writeFile(file('next.scad'), 'cube(7); translate([10, 0, 0]) cube(1);\n');
  await shown('next.scad', (now) => now.model?.parts[0].triangles === 24);
  session.setFollow(true);
});

test('a held file stays on screen whatever else is saved, until it is let go', async () => {
  await session.show(file('box.scad'), true);
  let state = session.snapshot();
  assert.equal(state.file, 'box.scad');
  assert.equal(state.pinned, true);
  assert.equal(state.follow, false, 'a held file is not followed away from');
  await writeFile(file('other.scad'), 'cube(2);\n');
  await until(() => session.snapshot().files.some((entry) => entry.label === 'other.scad'), 'the new file in the list');
  await session.settled();
  assert.equal(session.snapshot().file, 'box.scad');
  await session.unpin();
  state = session.snapshot();
  assert.equal(state.pinned, false);
  assert.equal(state.follow, true);
  assert.equal(state.file, 'box.scad', 'letting go does not switch by itself');
});

test('a file that the model reads is not a model of its own: the model is built again', async () => {
  await writeFile(file('size.scad'), 'size = 5;\n');
  await writeFile(file('main.scad'), 'include <size.scad>\ncube(size);\n');
  await shown('main.scad');
  const before = session.snapshot().model?.parts[0].hash;
  await writeFile(file('size.scad'), 'size = 9;\n');
  const state = await shown('main.scad', (now) => now.model?.parts[0].hash !== before);
  assert.equal(state.file, 'main.scad');
});

test('a broken file reports the error and keeps the last model that worked', async () => {
  // Held, so that a late report of a file saved by the test before cannot switch the preview away.
  await session.show(file('box.scad'), true);
  await shown('box.scad', (now) => now.status === 'ok' && now.model?.parts.length === 2);
  await writeFile(file('box.scad'), 'cube([1, 2, 3);\n');
  const state = await shown('box.scad', (now) => now.status === 'error');
  assert.match(state.error ?? '', /line 1/);
  assert.equal(state.model?.parts.length, 2, 'the last good model is still there');
  await writeFile(
    file('box.scad'),
    `${HELPER}\npart("base") cube([10, 10, 4]);\npart("lid") translate([0, 0, 4]) cube([10, 10, 2]);\n`,
  );
  await shown('box.scad', (now) => now.status === 'ok');
  await session.unpin();
});

test('of two requests in a row, the last one wins', async () => {
  const first = session.show(file('old.scad'));
  const second = session.show(file('box.scad'));
  await Promise.all([first, second]);
  const state = await session.settled();
  assert.equal(state.file, 'box.scad');
  assert.equal(state.status, 'ok');
  assert.equal(state.model?.file, 'box.scad');
});

async function topOf(part: string): Promise<{ hash: string; triangle: number }> {
  const info = session.snapshot().model?.parts.find((candidate) => candidate.name === part);
  assert.ok(info);
  const mesh = buildTopology(parseStl(await readFile(session.meshFile(info.hash) ?? '')));
  for (let t = 0; t < mesh.count; t++) {
    if (triangleNormal(mesh, t)[2] > 0.9) {
      return { hash: info.hash, triangle: t };
    }
  }
  throw new Error('no top');
}

test('a mark names a face, follows it through small changes, and is lost when the face goes away', async () => {
  const lidModel = (z: number): string =>
    `${HELPER}\npart("base") cube([10, 10, 4]);\npart("lid") translate([0, 0, ${z}]) cube([10, 10, 2]);\n`;
  const top = await topOf('lid');
  await session.addMark('lid', top.hash, top.triangle, [3, 4, 6]);
  let state = session.snapshot();
  assert.equal(state.marks.length, 1);
  assert.equal(state.marks[0].id, 'P2-1');
  assert.equal(state.marks[0].partId, 'P2');
  assert.deepEqual(state.marks[0].point, [3, 4, 6]);
  assert.equal(state.marks[0].face?.kind, 'flat');
  assert.equal(state.marks[0].face?.area, 100);
  assert.deepEqual(state.marks[0].face?.normal, [0, 0, 1]);
  assert.deepEqual([...(session.markTriangles('lid', top.hash, 1) ?? [])].length, 2);
  assert.equal(session.markTriangles('lid', 'f'.repeat(40), 1), null, 'not for a mesh that is no longer on screen');
  assert.equal(session.markTriangles('base', top.hash, 1), null);

  // A click on a mesh that has been replaced since, or on a triangle that does not exist, marks nothing.
  await session.addMark('lid', 'f'.repeat(40), 0, [0, 0, 0]);
  await session.addMark('lid', top.hash, 9999, [0, 0, 0]);
  await session.addMark('nobody', top.hash, 0, [0, 0, 0]);
  assert.equal(session.snapshot().marks.length, 1);

  // The lid moves by 0.3 mm: the mark is still on its top.
  await writeFile(file('box.scad'), lidModel(4.3));
  state = await shown('box.scad', (now) => now.model?.parts[1].hash !== top.hash);
  assert.equal(state.marks[0].id, 'P2-1');
  assert.equal(state.marks[0].face?.kind, 'flat');
  assert.ok(Math.abs((state.marks[0].face?.max[2] ?? 0) - 6.3) < 1e-4);
  assert.ok(session.markTriangles('lid', state.model?.parts[1].hash ?? '', 1));

  // The lid moves by 3 mm: nothing is at the marked spot any more. The mark is kept and says so.
  await writeFile(file('box.scad'), lidModel(7));
  state = await shown('box.scad', (now) => now.marks[0]?.face === null);
  assert.equal(state.marks[0].id, 'P2-1');
  assert.equal(session.markTriangles('lid', state.model?.parts[1].hash ?? '', 1), null);

  // Back where it was: the mark is on its face again.
  await writeFile(file('box.scad'), lidModel(4));
  state = await shown('box.scad', (now) => now.marks[0]?.face !== null);
  assert.equal(state.marks[0].face?.area, 100);

  // A second mark on the same part counts on; a removed number is not used again.
  const again = await topOf('lid');
  await session.addMark('lid', again.hash, again.triangle, [1, 1, 6]);
  await session.removeMark('lid', 2);
  await session.addMark('lid', again.hash, again.triangle, [2, 2, 6]);
  assert.deepEqual(
    session.snapshot().marks.map((mark) => mark.id),
    ['P2-1', 'P2-3'],
  );
  await session.removeMark('lid', 3);
});

test('a build says how far it is, and the next one how long the last one took', async () => {
  const seen: Progress[] = [];
  const watch = session.onProgress((progress) => seen.push(progress));
  await session.show(file('box.scad'), true);
  await session.show(file('box.scad'), true);
  watch.dispose();
  assert.deepEqual(
    seen.slice(-3).map((progress) => [progress.done, progress.total]),
    [
      [0, 2],
      [1, 2],
      [2, 2],
    ],
  );
  assert.ok((seen.at(-1)?.expected ?? 0) > 0);
  assert.equal(session.snapshot().progress, null, 'nothing is running any more');
  await session.unpin();
});

test('the whole model is written as one 3MF file', async () => {
  const out = file('whole.3mf');
  await session.exportModel(out);
  assert.equal((await readFile(out)).subarray(0, 2).toString(), 'PK');
});

// ---- the bridge between a session and the page that draws it ----

let bambuStudioMissing = false;
let printSettings: PrintSettings = { printer: '', size: DEFAULT_SIZE, layFlat: true, split: true };

function connect(fixed = false): {
  bridge: Bridge;
  posts: HostMessage[];
  calls: string[];
  views: Map<string, SavedView>;
} {
  const posts: HostMessage[] = [];
  const calls: string[] = [];
  const views = new Map<string, SavedView>();
  const services: BridgeServices = {
    copy: (text) => {
      calls.push(`copy ${text}`);
      return text === 'fail' ? Promise.reject(new Error('no clipboard')) : Promise.resolve(true);
    },
    saveFile: async (suggested, write) => {
      calls.push(`save ${suggested.name}.${suggested.ext} near ${path.basename(suggested.near)}`);
      if (suggested.name === 'base') {
        return null; // the user pressed Cancel
      }
      const target = file(`saved-${suggested.name}.${suggested.ext}`);
      await write(target);
      return target;
    },
    openInBambuStudio: async (model, parts) => {
      calls.push(`open ${model}: ${parts.map((part) => part.name).join(', ')}`);
      if (bambuStudioMissing) {
        throw new Error('Bambu Studio was not found.');
      }
      const targets = parts.map((part) => file(`handed-${model}-${part.name}.stl`));
      await Promise.all(parts.map((part, index) => copyFile(part.mesh, targets[index])));
      return targets;
    },
    openPlate: async (model, name, data) => {
      calls.push(`plate ${model}/${name}`);
      if (bambuStudioMissing) {
        throw new Error('Bambu Studio was not found.');
      }
      const target = file(`handed-${name}.3mf`);
      await writeFile(target, data);
      return target;
    },
    prints: openPrintLists(path.join(stateDir, 'print-lists')),
    printSettings: () => printSettings,
    savePrintSettings: (settings) => {
      printSettings = settings;
      return Promise.resolve();
    },
    loadView: (modelPath) => views.get(modelPath) ?? null,
    saveView: (modelPath, view) => void views.set(modelPath, view),
    saveUi: (ui) => void calls.push(`ui ${JSON.stringify(ui)}`),
    setFollow: (follow) => void calls.push(`follow ${String(follow)}`),
    move: (to) => void calls.push(`move ${to}`),
    ready: (webgl) => void calls.push(`ready ${String(webgl)}`),
  };
  const bridge = new Bridge(session, (message) => posts.push(message), services, undefined, fixed);
  return { bridge, posts, calls, views };
}

test('the viewer of one file stays on that file, and its window button reaches the editor', async () => {
  const { bridge, calls } = connect(true);
  try {
    const shown = session.snapshot().file;
    assert.ok(shown);
    const other = session.snapshot().files.find((entry) => entry.label !== shown);
    assert.ok(other, 'there is another file that could be chosen');
    await bridge.handle({ type: 'select', path: other.path });
    await bridge.handle({ type: 'setFollow', follow: false });
    await bridge.handle({ type: 'unpin' });
    assert.equal(session.snapshot().file, shown);
    await bridge.handle({ type: 'move', to: 'newWindow' });
    await bridge.handle({ type: 'move', to: 'mainWindow' });
    await bridge.handle({ type: 'move', to: 'somewhere' });
    assert.deepEqual(calls, ['move newWindow', 'move mainWindow']);
  } finally {
    bridge.dispose();
  }
});

test('the page gets the state when it starts, with the view it had of that model', async () => {
  const { bridge, posts, calls, views } = connect();
  try {
    const view: SavedView = { hidden: ['lid'], glass: [], xray: true, cut: { axis: 'z', t: 0.25, flip: true } };
    await bridge.handle({ type: 'saveView', path: file('box.scad'), view });
    assert.deepEqual(views.get(file('box.scad')), view);
    // A view that is not a view is not kept.
    await bridge.handle({ type: 'saveView', path: file('old.scad'), view: { hidden: 'lid' } });
    await bridge.handle({ type: 'saveView', path: file('old.scad'), view: null });
    assert.equal(views.has(file('old.scad')), false);
    await bridge.handle({
      type: 'saveView',
      path: file('old.scad'),
      view: { hidden: [], glass: [], cut: { axis: 'w', t: 7, flip: 'yes' } },
    });
    assert.deepEqual(views.get(file('old.scad')), {
      hidden: [],
      glass: [],
      xray: false,
      cut: { axis: null, t: 1, flip: false },
    });

    await bridge.handle({ type: 'ready', webgl: true });
    assert.deepEqual(calls, ['ready true']);
    assert.equal(posts.length, 1);
    const first = posts[0];
    assert.ok(first.type === 'state');
    assert.equal(first.state.file, 'box.scad');
    assert.deepEqual(first.view, view);
  } finally {
    bridge.dispose();
  }
});

test('the page gets meshes by name, and only meshes', async () => {
  const { bridge, posts } = connect();
  try {
    const hash = session.snapshot().model?.parts[0].hash ?? '';
    await bridge.handle({ type: 'getMesh', hash });
    await bridge.handle({ type: 'getMesh', hash: '0'.repeat(40) });
    await bridge.handle({ type: 'getMesh', hash: '../part-ids.json' });
    const [mesh, gone, outside] = posts;
    assert.ok(mesh.type === 'mesh' && mesh.data);
    assert.equal(mesh.data.byteLength, 84 + 12 * 50);
    assert.ok(gone.type === 'mesh' && gone.data === null);
    assert.ok(outside.type === 'mesh' && outside.data === null);
  } finally {
    bridge.dispose();
  }
});

test('the page can ask for what a person can ask for, and nothing else', async () => {
  const { bridge, posts, calls } = connect();
  try {
    // A file from the list is shown; a path that is not in the list is not.
    await bridge.handle({ type: 'select', path: file('old.scad') });
    assert.equal(session.snapshot().file, 'old.scad');
    await bridge.handle({ type: 'select', path: '/etc/passwd' });
    await bridge.handle({ type: 'select', path: file('.hidden/secret.scad') });
    assert.equal(session.snapshot().file, 'old.scad');
    await bridge.handle({ type: 'select', path: file('box.scad') });

    await bridge.handle({ type: 'setFollow', follow: false });
    await bridge.handle({ type: 'saveUi', ui: { views: false, actions: true } });
    await bridge.handle({ type: 'copy', text: 'P2 lid' });
    await bridge.handle({ type: 'copy', text: 'fail' });
    assert.deepEqual(calls, [
      'follow false',
      'ui {"views":false,"actions":true,"mouse":true}',
      'copy P2 lid',
      'copy fail',
    ]);
    assert.deepEqual(
      posts.filter((message) => message.type === 'copied'),
      [
        { type: 'copied', text: 'P2 lid', ok: true },
        { type: 'copied', text: 'fail', ok: false },
      ],
    );

    // Things that are not messages are ignored.
    for (const junk of [
      null,
      42,
      'ready',
      [],
      {},
      { type: 7 },
      { type: 'nonsense' },
      { type: 'addMark', part: 'lid' },
    ]) {
      await bridge.handle(junk);
    }
    assert.equal(session.snapshot().marks.length, 1);
  } finally {
    bridge.dispose();
  }
});

test('the parts go to Bambu Studio as one file each, and the page hears how it went', async () => {
  const { bridge, posts, calls } = connect();
  try {
    await bridge.handle({ type: 'openInBambuStudio' });
    bambuStudioMissing = true;
    await bridge.handle({ type: 'openInBambuStudio' });
    assert.deepEqual(calls, ['open box: base, lid', 'open box: base, lid']);
    assert.deepEqual(
      posts.filter((message) => message.type === 'opened'),
      [
        { type: 'opened', error: null, sent: 2, left: 0 },
        { type: 'opened', error: 'Bambu Studio was not found.' },
      ],
    );
    // Each file is the mesh of its part, as the engine wrote it.
    const parts = session.snapshot().model?.parts ?? [];
    for (const part of parts) {
      const mesh = session.meshFile(part.hash);
      assert.ok(mesh);
      assert.deepEqual(await readFile(file(`handed-box-${part.name}.stl`)), await readFile(mesh));
    }
  } finally {
    bambuStudioMissing = false;
    bridge.dispose();
  }
});

test('only the parts that are shown go to Bambu Studio', async () => {
  const { bridge, posts, calls } = connect();
  try {
    await bridge.handle({ type: 'openInBambuStudio', only: ['lid', 'not a part'] });
    await bridge.handle({ type: 'openInBambuStudio', only: [] });
    await bridge.handle({ type: 'openInBambuStudio', only: 'lid' }); // not a list: all of them
    assert.deepEqual(calls, ['open box: lid', 'open box: base, lid']);
    assert.deepEqual(
      posts.filter((message) => message.type === 'opened'),
      [
        { type: 'opened', error: null, sent: 1, left: 1 },
        { type: 'opened', error: 'No part is shown.' },
        { type: 'opened', error: null, sent: 2, left: 0 },
      ],
    );
  } finally {
    bridge.dispose();
  }
});

test('print jobs wait for a printer, go out one by one, and are kept', async () => {
  const { bridge, posts, calls } = connect();
  const list = (): Extract<HostMessage, { type: 'print' }> => {
    const last = posts.filter((message) => message.type === 'print').at(-1);
    assert.ok(last);
    return last;
  };
  const only = ['base', 'lid'];
  const small = { width: 20, depth: 20, height: 20 }; // room for one part at a time
  try {
    await bridge.handle({ type: 'openPrint', only });
    assert.equal(list().list, null);
    assert.equal(list().error, null, 'no printer yet: the page asks for one');

    await bridge.handle({ type: 'setPrint', settings: { printer: 'custom', size: small }, only });
    assert.equal(list().settings.printer, 'custom');
    assert.equal(list().list?.jobs.length, 2);
    const [first, second] = list().list?.jobs ?? [];

    bambuStudioMissing = true;
    await bridge.handle({ type: 'sendJob', job: first.id });
    assert.match(list().error ?? '', /not found/);
    assert.equal(list().list?.jobs[0].sentAt, null, 'a job that did not get there is not marked');
    bambuStudioMissing = false;
    await bridge.handle({ type: 'sendJob', job: first.id });
    assert.equal(list().error, null);
    assert.ok(list().list?.jobs[0].sentAt);
    assert.equal(list().list?.jobs[1].sentAt, null);
    assert.deepEqual(calls, ['plate box/box-1', 'plate box/box-1']);
    assert.equal((await readFile(file('handed-box-1.3mf'))).subarray(0, 2).toString(), 'PK');

    // A list that is under way stays, whatever is shown now. It is made again only when asked to.
    await bridge.handle({ type: 'openPrint', only: ['lid'] });
    assert.deepEqual(
      list().list?.jobs.map((job) => job.id),
      [first.id, second.id],
    );
    await bridge.handle({ type: 'sendJob', job: 'gone' });
    assert.equal(calls.length, 2);
    await bridge.handle({ type: 'makePrint', only: ['lid'] });
    assert.deepEqual(
      list().list?.parts.map((part) => part.name),
      ['lid'],
    );
    // Nothing of this one was sent, so it follows what is on screen.
    await bridge.handle({ type: 'openPrint', only });
    assert.equal(list().list?.jobs.length, 2);
    // Everything of this one was sent: the next one may begin.
    for (const job of list().list?.jobs ?? []) {
      await bridge.handle({ type: 'sendJob', job: job.id });
    }
    await bridge.handle({ type: 'openPrint', only });
    assert.ok(list().list?.jobs.every((job) => job.sentAt));
    await bridge.handle({ type: 'openPrint', only: ['base'] });
    assert.equal(list().list?.jobs.length, 1);

    await bridge.handle({ type: 'clearPrint' });
    assert.equal(list().list, null);
    await bridge.handle({ type: 'openPrint', only: 'lid' });
    assert.equal(list().list, null, 'no part was named');
  } finally {
    bambuStudioMissing = false;
    bridge.dispose();
  }
});

test('parts get file names that can stand side by side in one folder', () => {
  assert.deepEqual(partFileNames(['lid', 'Lid', 'a/b', 'a:b', '', 'lid']), [
    'lid',
    'Lid (2)',
    'a_b',
    'a_b (2)',
    'part',
    'lid (3)',
  ]);
  assert.equal(partFileNames(['長'.repeat(200)])[0].length, 80);
});

test('a part is saved as STL and the model as 3MF, where the user says', async () => {
  const { bridge, posts, calls } = connect();
  try {
    const parts = session.snapshot().model?.parts ?? [];
    await bridge.handle({ type: 'saveStl', hash: parts[1].hash, name: 'lid' });
    await bridge.handle({ type: 'saveStl', hash: parts[0].hash, name: 'base' }); // cancelled
    await bridge.handle({ type: 'saveStl', hash: '0'.repeat(40), name: 'ghost' }); // not a part on screen
    await bridge.handle({ type: 'export3mf' });
    assert.deepEqual(calls, [
      'save lid.stl near box.scad',
      'save base.stl near box.scad',
      'save box.3mf near box.scad',
    ]);
    assert.deepEqual(
      posts.filter((message) => message.type === 'saved'),
      [
        { type: 'saved', what: 'stl', path: file('saved-lid.stl'), error: null },
        { type: 'saved', what: 'stl', path: null, error: null },
        { type: 'saved', what: '3mf', path: file('saved-box.3mf'), error: null },
      ],
    );
    assert.equal((await readFile(file('saved-lid.stl'))).length, 84 + 12 * 50);
    assert.equal((await readFile(file('saved-box.3mf'))).subarray(0, 2).toString(), 'PK');
  } finally {
    bridge.dispose();
  }
});

test('a mark is put on and taken off through the bridge, and its triangles are handed out', async () => {
  const { bridge, posts } = connect();
  try {
    const top = await topOf('base');
    await bridge.handle({ type: 'addMark', part: 'base', hash: top.hash, triangle: top.triangle, point: [5, 5, 4] });
    const marks = session.snapshot().marks;
    assert.deepEqual(
      marks.map((mark) => mark.id),
      ['P1-1', 'P2-1'],
    );
    const states = posts.filter((message) => message.type === 'state');
    assert.equal(states.at(-1)?.state.marks.length, 2, 'the page is told');
    await bridge.handle({ type: 'getFace', part: 'base', hash: top.hash, n: 1 });
    await bridge.handle({ type: 'getFace', part: 'base', hash: top.hash, n: 5 });
    const faces = posts.filter((message) => message.type === 'face');
    assert.equal(faces[0].triangles?.length, 2);
    assert.equal(faces[1].triangles, null);
    await bridge.handle({ type: 'addMark', part: 'base', hash: top.hash, triangle: top.triangle, point: [5, 'x', 4] });
    assert.equal(session.snapshot().marks.length, 2);
    await bridge.handle({ type: 'removeMark', part: 'base', n: 1 });
    assert.deepEqual(
      session.snapshot().marks.map((mark) => mark.id),
      ['P2-1'],
    );
  } finally {
    bridge.dispose();
  }
});

test('a page that has gone gets nothing more', async () => {
  const { bridge, posts } = connect();
  bridge.dispose();
  await session.reload();
  assert.equal(posts.length, 0);
});

test('a part name becomes a file name that every system accepts', () => {
  assert.equal(safeFileName('lid'), 'lid');
  assert.equal(safeFileName('a/b\\c:d*e?"f<g>h|i'), 'a_b_c_d_e__f_g_h_i');
  assert.equal(safeFileName('..'), 'part');
  assert.equal(safeFileName('  '), 'part');
  assert.equal(safeFileName('日本語 の 部品'), '日本語 の 部品');
});
