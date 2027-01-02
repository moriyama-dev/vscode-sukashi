import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parseStl } from '../../src/core/faces';
import { bestPose, hull, isLabel, type Point, type Pose, splitPieces, turnPoint, UPRIGHT } from '../../src/core/pieces';
import { fitsBed, GAP, meets, packPlates } from '../../src/core/plates';
import { openPrintLists, type PartMesh, type PrintLists } from '../../src/core/print-list';
import { shadow } from '../../src/core/shadow';
import { write3mf } from '../../src/core/three-mf';
import { type Bed, bedOf, parsePrintSettings, PRINTERS, type PrintSettings } from '../../src/shared/printers';
import { build, HELPER, tempDir } from './helpers';

let dir = '';
let remove: () => Promise<void> = () => Promise.resolve();
let parts: Record<string, PartMesh>;
let meshes: Record<string, Float32Array>;

before(async () => {
  ({ dir, remove } = await tempDir('print'));
  const result = await build(
    dir,
    'things.scad',
    `${HELPER}
part("rail") translate([0, 0, 100]) cube([22, 245, 246]);
part("legs") { cube([10, 10, 60]); translate([100, 0, 0]) cube([10, 10, 60]); }
part("hollow") difference() { cube(20); translate([5, 5, 5]) cube(10); }
part("words") { cube([8, 30, 1]); translate([12, 0, 0]) cube([8, 30, 1]); translate([24, 0, 0]) cube([8, 30, 1]); }
part("mast") cube([20, 20, 400]);
part("wedge") rotate([30, 0, 0]) cube([40, 30, 10]);
part("rod") cube([8, 300, 8]);
part("ball") translate([0, 0, 30]) sphere(10, $fn = 24);
`,
  );
  assert.ok(result.ok, result.ok ? '' : result.error);
  parts = Object.fromEntries(
    result.parts.map(({ name, hash }) => [name, { name, hash, mesh: path.join(dir, `${hash}.stl`) }]),
  );
  meshes = {};
  for (const part of Object.values(parts)) {
    meshes[part.name] = parseStl(await readFile(part.mesh));
  }
});
after(() => remove());

const settings = (printer: string, more: Partial<PrintSettings> = {}): PrintSettings => ({
  ...parsePrintSettings({ printer }),
  ...more,
});
const bed = (printer: string): Bed => {
  const found = bedOf(settings(printer));
  assert.ok(found);
  return found;
};
const near = (actual: number, expected: number, what = ''): void =>
  assert.ok(Math.abs(actual - expected) < 0.01, `${what} ${actual} is not ${expected}`);

test('the room of every printer follows from its data', () => {
  assert.equal(new Set(PRINTERS.map((printer) => printer.id)).size, PRINTERS.length);
  assert.deepEqual(bed('a1').middle, { width: 256, depth: 256, height: 256 });
  assert.deepEqual(bed('a1-mini').middle, { width: 180, depth: 180, height: 180 });
  // Two nozzles: what one of them reaches around the middle of the bed.
  assert.deepEqual(bed('h2d').middle, { width: 300, depth: 320, height: 325 });
  assert.deepEqual(bed('x2d').middle, { width: 256, depth: 256, height: 261 });
  assert.equal(bedOf(settings('')), null);
  const own = bedOf(settings('custom', { size: { width: 300, depth: 200, height: 150 } }));
  assert.deepEqual(own?.middle, { width: 300, depth: 200, height: 150 });
});

test('the setting offers the same printers as the page', async () => {
  const manifest = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    contributes: { configuration: { properties: Record<string, { enum: string[]; enumItemLabels: string[] }> } };
  };
  const setting = manifest.contributes.configuration.properties['sukashi.print.printer'];
  assert.deepEqual(setting.enum, ['', ...PRINTERS.map((printer) => printer.id), 'custom']);
  assert.deepEqual(
    setting.enumItemLabels.slice(1, -1),
    PRINTERS.map((printer) => printer.name),
  );
});

test('settings that make no sense are replaced', () => {
  const defaults = { printer: '', size: { width: 220, depth: 220, height: 250 }, layFlat: true, split: true };
  for (const nonsense of [null, 7, 'a1', [], { printer: 'toaster', size: { width: -1, depth: '9', height: 1e9 } }]) {
    assert.deepEqual(parsePrintSettings(nonsense), defaults);
  }
  assert.equal(parsePrintSettings({ printer: 'a1', layFlat: false }).layFlat, false);
});

test('shapes that do not touch are taken apart, hollows and lettering are not', () => {
  const legs = splitPieces(meshes.legs);
  assert.equal(legs.length, 2);
  assert.equal(legs[0].length + legs[1].length, meshes.legs.length);
  assert.equal(splitPieces(meshes.hollow).length, 1, 'the wall of the hollow stays with its cube');
  assert.equal(splitPieces(meshes.rail)[0], meshes.rail);
  assert.equal(isLabel(meshes.words), true);
  assert.equal(isLabel(meshes.legs), false);
});

const anything = (): boolean => true;

test('a part is laid on its best side', () => {
  const rail = bestPose(meshes.rail, true, fitsBed(bed('a1')));
  assert.ok(rail);
  near(rail.size[2], 22, 'height of the rail');
  near(Math.max(rail.size[0], rail.size[1]), 246);
  const standing = bestPose(meshes.rail, false, anything);
  assert.deepEqual(standing?.turn, UPRIGHT);
  near(standing?.size[2] ?? 0, 246);

  const wedge = bestPose(meshes.wedge, true, anything);
  near(wedge?.size[2] ?? 0, 10, 'a tilted plate lies flat');
  near((wedge?.size[0] ?? 0) * (wedge?.size[1] ?? 0), 1200);

  const mast = bestPose(meshes.mast, true, fitsBed(bed('a1')));
  assert.equal(mast, null, 'longer than the diagonal of the bed');
  const rod = bestPose(meshes.rod, true, fitsBed(bed('a1')));
  assert.ok(rod && rod.size[0] < 254 && rod.size[1] < 254, 'a long rod goes across the bed');
  assert.ok(bestPose(meshes.ball, true, anything), 'a ball has no flat side and is still placed');
});

test('turning a part never mirrors or stretches it', () => {
  for (const mesh of Object.values(meshes)) {
    const pose = bestPose(mesh, true, anything);
    assert.ok(pose);
    const [a, b, c] = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ].map(([x, y, z]) => turnPoint(pose.turn, x, y, z));
    const volume =
      a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    assert.ok(Math.abs(volume - 1) < 1e-9);
    for (const side of [a, b, c]) {
      assert.ok(Math.abs(Math.hypot(...side) - 1) < 1e-9);
    }
  }
});

test('the hull of points is their outline', () => {
  const square: Point[] = [[0, 0], [2, 0], [1, 1], [2, 2], [0, 2], [1, 0]]; // prettier-ignore
  assert.deepEqual(hull(square), [[0, 0], [2, 0], [2, 2], [0, 2]]); // prettier-ignore
});

const block = (width: number, depth: number, height = 10): Pose => ({
  turn: UPRIGHT,
  size: [width, depth, height],
  outline: [
    [-width / 2, -depth / 2],
    [width / 2, -depth / 2],
    [width / 2, depth / 2],
    [-width / 2, depth / 2],
  ],
});

/** Checks everything a plate has to be: on the bed, in the middle, with gaps, and clear of what must stay empty. */
function checkPlates(pieces: Pose[], on: Bed): number {
  const { plates, left } = packPlates(
    pieces.map((pose, item) => ({ item, pose })),
    on,
  );
  const seen = [...left, ...plates.flatMap((plate) => plate.spots.map((spot) => spot.item))].sort((a, b) => a - b);
  assert.deepEqual(
    seen,
    pieces.map((_, i) => i),
    'every piece exactly once',
  );
  for (const { spots, nudge } of plates) {
    const boxes = spots.map(({ pose, at }) => ({
      x0: at[0] - pose.size[0] / 2,
      x1: at[0] + pose.size[0] / 2,
      y0: at[1] - pose.size[1] / 2,
      y1: at[1] + pose.size[1] / 2,
      height: pose.size[2],
    }));
    const all = {
      x0: Math.min(...boxes.map((box) => box.x0)),
      x1: Math.max(...boxes.map((box) => box.x1)),
      y0: Math.min(...boxes.map((box) => box.y0)),
      y1: Math.max(...boxes.map((box) => box.y1)),
      height: Math.max(...boxes.map((box) => box.height)),
    };
    assert.ok(
      on.nozzles.some(
        (reach) =>
          all.x0 >= reach.x0 + 0.99 &&
          all.x1 <= reach.x1 - 0.99 &&
          all.y0 >= reach.y0 + 0.99 &&
          all.y1 <= reach.y1 - 0.99 &&
          all.height <= reach.height + 0.01,
      ),
      `one nozzle reaches the whole plate: ${JSON.stringify(all)}`,
    );
    if (!nudge) {
      // Bambu Studio puts the group in the middle; then it must not move.
      near((all.x0 + all.x1) / 2, on.width / 2);
      near((all.y0 + all.y1) / 2, on.depth / 2);
    }
    boxes.forEach((a, i) => {
      for (const b of boxes.slice(i + 1)) {
        const apart = Math.max(a.x0 - b.x1, b.x0 - a.x1, a.y0 - b.y1, b.y0 - a.y1);
        assert.ok(apart > GAP - 0.01, `pieces ${apart} mm apart`);
      }
    });
    for (const { pose, at } of spots) {
      assert.ok(!on.excluded.some((rect) => meets(pose.outline, at, rect)), 'clear of the cutter');
    }
  }
  return plates.length;
}

test('pieces are placed without touching, on every printer', () => {
  let seed = 7;
  const random = (from: number, to: number): number => {
    seed = (seed * 48271) % 2147483647;
    return from + (seed / 2147483647) * (to - from);
  };
  for (const printer of PRINTERS) {
    for (let round = 0; round < 12; round++) {
      const largest = [40, 120, 250, 330][round % 4];
      const pieces = Array.from({ length: 1 + Math.floor(random(0, 30)) }, () =>
        block(random(2, largest), random(2, largest), random(1, 300)),
      );
      checkPlates(pieces, bed(printer.id));
    }
  }
});

test('a plate is filled before the next one is begun', () => {
  // 256 - 2 * 5 = 246: four squares of 120 with the gap between them, exactly.
  assert.equal(
    checkPlates(
      Array.from({ length: 4 }, () => block(120, 120)),
      bed('a1'),
    ),
    1,
  );
  assert.equal(
    checkPlates(
      Array.from({ length: 5 }, () => block(120, 120)),
      bed('a1'),
    ),
    2,
  );
  assert.equal(checkPlates([block(246, 246)], bed('a1')), 1);
  assert.equal(checkPlates([block(254, 254)], bed('a1')), 1, 'alone it may come close to the edge');
  assert.equal(packPlates([{ item: 0, pose: block(255, 255) }], bed('a1')).left.length, 1);
  assert.equal(packPlates([{ item: 0, pose: block(10, 10, 257) }], bed('a1')).left.length, 1);
});

test('a piece that only fits beside the cutter says that it has to be moved', () => {
  const { plates, left } = packPlates([{ item: 0, pose: block(232, 232) }], bed('p1s'));
  assert.deepEqual(left, []);
  assert.equal(plates[0].nudge, true);
  checkPlates([block(232, 232)], bed('p1s'));
  checkPlates([block(320, 100)], bed('h2d'));
});

/** The area inside loops, holes taken off (they run the other way round). */
const areaOf = (loops: Point[][]): number =>
  Math.abs(
    loops.reduce(
      (sum, loop) =>
        sum +
        loop.reduce(
          (part, [x, y], i) => part + x * loop[(i + 1) % loop.length][1] - loop[(i + 1) % loop.length][0] * y,
          0,
        ) /
          2,
      0,
    ),
  );

test('the picture of a piece is its true shape seen from above, with its holes', async () => {
  const result = await build(
    dir,
    'shapes.scad',
    `${HELPER}
part("frame") difference() { cube([60, 40, 5]); translate([10, 10, -1]) cube([40, 20, 7]); }
part("ramp") linear_extrude(4) polygon([[0, 0], [80, 0], [0, 50]]);
part("post") translate([200, 100, 0]) cube([8, 8, 30]);
`,
  );
  assert.ok(result.ok, result.ok ? '' : result.error);
  const mesh = async (name: string): Promise<Float32Array> =>
    parseStl(await readFile(path.join(dir, `${result.parts.find((part) => part.name === name)?.hash}.stl`)));
  const extent = (loops: Point[][], k: number): number[] => {
    const values = loops.flat().map((point) => point[k]);
    return [Math.min(...values), Math.max(...values)];
  };

  // A frame is a ring: the hole is a loop of its own, and is not filled.
  const frame = shadow(await mesh('frame'), UPRIGHT);
  assert.equal(frame.length, 2);
  assert.deepEqual(
    frame.map((loop) => loop.length),
    [4, 4],
  );
  near(areaOf(frame), 60 * 40 - 40 * 20, 'the area of the frame');
  // It lies around the middle of its box, wherever it was in the model.
  assert.deepEqual(extent(frame, 0), [-30, 30]);
  assert.deepEqual(extent(frame, 1), [-20, 20]);
  const post = shadow(await mesh('post'), UPRIGHT);
  assert.deepEqual(extent(post, 0), [-4, 4]);

  // A slanted edge is one straight line, not the steps of the grid, and the hull's missing corner stays missing.
  const ramp = shadow(await mesh('ramp'), UPRIGHT);
  assert.equal(ramp.length, 1);
  assert.ok(ramp[0].length <= 6, `${ramp[0].length} points for a triangle`);
  const area = areaOf(ramp);
  assert.ok(area >= 2000 && area < 2000 * 1.05, `the area of the ramp is ${area}`);

  // Lying on its side, the frame is a bar.
  const side = shadow(await mesh('frame'), [1, 0, 0, 0, 0, -1, 0, 1, 0]);
  assert.equal(side.length, 1);
  near(areaOf(side), 60 * 5, 'the area of the frame seen from its side');
  assert.deepEqual(shadow(new Float32Array(0), UPRIGHT), []);
});

test('a 3MF file carries each piece with its name, turned and in its place', async () => {
  const rail = bestPose(meshes.rail, true, anything);
  const ball = bestPose(meshes.ball, true, anything);
  assert.ok(rail && ball);
  const out = path.join(dir, 'plate.3mf');
  await writeFile(
    out,
    write3mf([
      { name: 'レール <1> & "2"', positions: meshes.rail, turn: rail.turn, at: [128, 128] },
      { name: 'ball', positions: meshes.ball, turn: ball.turn, at: [300, 40] },
    ]),
  );
  // OpenSCAD itself reads it back: nothing lost, nothing mirrored, everything on the bed.
  const back = await build(dir, 'back.scad', `${HELPER}\npart("plate") import("plate.3mf");\n`);
  assert.ok(back.ok, JSON.stringify(back));
  const shapes = splitPieces(parseStl(await readFile(path.join(dir, `${back.parts[0].hash}.stl`))));
  assert.equal(shapes.length, 2);
  const boxes = shapes
    .map((positions) => {
      const axis = (k: number): number[] => [...positions.filter((_, i) => i % 3 === k)];
      return [0, 1, 2].map((k) => [Math.min(...axis(k)), Math.max(...axis(k))]);
    })
    .sort((a, b) => a[0][0] - b[0][0]);
  near(boxes[0][2][0], 0);
  near(boxes[0][2][1], 22);
  near(boxes[0][0][0] + boxes[0][0][1], 256);
  near(boxes[1][2][0], 0);
  near(boxes[1][0][0] + boxes[1][0][1], 600);
  near(boxes[1][1][0] + boxes[1][1][1], 80);
});

// ---- the list that is kept ----

const names = (list: { jobs: { pieces: { name: string }[] }[] } | null): string[][] =>
  (list?.jobs ?? []).map((job) => job.pieces.map((piece) => piece.name).sort());

test('a list is kept with its meshes, and remembers what was sent', async () => {
  const root = path.join(dir, 'lists');
  const lists = openPrintLists(root);
  const chosen = [parts.rail, parts.legs, parts.words, parts.mast];
  const made = await lists.make('/m/a.scad', chosen, settings('a1'));
  assert.deepEqual(names(made).flat().sort(), ['legs (1)', 'legs (2)', 'rail', 'words']);
  assert.deepEqual(
    made.tooBig.map((part) => part.name),
    ['mast'],
  );
  assert.deepEqual(made.tooBig[0].size, { width: 20, depth: 20, height: 400 });
  // Every piece comes with its picture. A leg lies flat: 10 mm by 60 mm, drawn at most half a grid cell wider.
  const pieces = made.jobs.flatMap((job) => job.pieces);
  assert.ok(pieces.every((piece) => piece.shape.length >= 1));
  for (const leg of pieces.filter((piece) => piece.part === 'legs')) {
    const area = areaOf(leg.shape);
    assert.ok(area >= 600 && area < 600 * 1.08, `the area of a leg is ${area}`);
  }
  await lists.sent('/m/a.scad', made.jobs[0].id);

  // A list that was made before there were pictures gets them when it is read.
  const listFile = path.join(root, (await readdir(root))[0], 'list.json');
  const before041 = JSON.parse(await readFile(listFile, 'utf8')) as { jobs: { pieces: { shape?: unknown }[] }[] };
  for (const piece of before041.jobs.flatMap((job) => job.pieces)) {
    delete piece.shape;
  }
  await writeFile(listFile, JSON.stringify(before041));
  const upgraded = await openPrintLists(root).get('/m/a.scad', settings('a1'));
  assert.deepEqual(
    upgraded?.jobs.map((job) => job.pieces.map((piece) => piece.shape)),
    made.jobs.map((job) => job.pieces.map((piece) => piece.shape)),
  );
  assert.match(await readFile(listFile, 'utf8'), /"shape"/);

  // Another window, or the next day.
  const later: PrintLists = openPrintLists(root);
  const found = await later.get('/m/a.scad', settings('a1'));
  assert.ok(found?.jobs[0].sentAt);
  assert.equal(found.jobs[0].id, made.jobs[0].id);
  const file = await later.file('/m/a.scad', made.jobs[1].id);
  assert.equal(file?.number, 2);
  assert.equal(file.data.subarray(0, 2).toString(), 'PK');
  assert.equal(await later.file('/m/a.scad', 'no such job'), null);
  assert.equal(await later.get('/m/b.scad', settings('a1')), null);
  await later.clear('/m/a.scad');
  assert.equal(await later.get('/m/a.scad', settings('a1')), null);
});

test('another printer divides again what was not sent yet, and only that', async () => {
  const lists = openPrintLists(path.join(dir, 'again'));
  const made = await lists.make('m', [parts.rail, parts.legs, parts.rod], settings('a1'));
  const first = made.jobs.find((job) => job.pieces.some((piece) => piece.name === 'rail'));
  assert.ok(first);
  await lists.sent('m', first.id);
  const open = made.jobs.filter((job) => job !== first).flatMap((job) => job.pieces.map((piece) => piece.name));

  const mini = await lists.get('m', settings('a1-mini'));
  assert.ok(mini);
  assert.equal(mini.jobs[0].id, first.id, 'what was sent stays');
  const waiting = [
    ...mini.jobs.slice(1).flatMap((job) => job.pieces.map((piece) => piece.name)),
    ...mini.tooBig.map((part) => part.name),
  ];
  assert.deepEqual(waiting.sort(), open.sort());
  assert.ok(mini.tooBig.some((part) => part.name === 'rod'));

  const back = await lists.get('m', settings('a1'));
  assert.deepEqual(back?.tooBig, [], 'what was too large for the small printer is back');
  const same = await lists.get('m', settings('a1'));
  assert.deepEqual(same, back, 'nothing moves without a reason');
  assert.deepEqual(await lists.get('m', settings('')), back, 'without a printer the list stays as it is');

  const whole = await lists.get('m', settings('a1', { split: false }));
  assert.ok(whole?.jobs.flatMap((job) => job.pieces).some((piece) => piece.name === 'legs') || first.pieces.length > 1);
});

test('lettering that is too wide for the bed is divided after all', async () => {
  const lists = openPrintLists(path.join(dir, 'words'));
  const small = settings('custom', { size: { width: 30, depth: 40, height: 40 } });
  const made = await lists.make('m', [parts.words], small);
  assert.deepEqual(names(made).flat().sort(), ['words (1)', 'words (2)', 'words (3)']);
});

test('old lists make room for new ones', async () => {
  const lists = openPrintLists(path.join(dir, 'many'));
  for (let i = 0; i < 22; i++) {
    await lists.make(`m${i}`, [parts.hollow], settings('a1'));
  }
  assert.ok(await lists.get('m21', settings('a1')));
  const kept = await Promise.all(Array.from({ length: 22 }, (_, i) => lists.get(`m${i}`, settings('a1'))));
  assert.equal(kept.filter(Boolean).length, 20);
});
