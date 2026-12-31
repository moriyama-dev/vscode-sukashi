import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import {
  buildTopology,
  describeFace,
  faceAt,
  nearestTriangle,
  type Topology,
  triangleNormal,
} from '../../src/core/faces';
import type { Vec3 } from '../../src/shared/protocol';
import { meshOf, tempDir } from './helpers';

let dir = '';
let remove: () => Promise<void> = () => Promise.resolve();
before(async () => {
  ({ dir, remove } = await tempDir('faces'));
});
after(() => remove());

/** The first triangle whose normal and middle pass the check. */
function pick(mesh: Topology, check: (normal: Vec3, middle: Vec3) => boolean): number {
  for (let t = 0; t < mesh.count; t++) {
    const p = mesh.positions;
    const middle: Vec3 = [0, 1, 2].map(
      (axis) => (p[t * 9 + axis] + p[t * 9 + 3 + axis] + p[t * 9 + 6 + axis]) / 3,
    ) as Vec3;
    if (mesh.areas[t] > 0 && check(triangleNormal(mesh, t), middle)) {
      return t;
    }
  }
  throw new Error('no such triangle');
}

/** Without the sign of a zero, which a cross product can leave behind. */
const plain = (vector: Vec3): number[] => vector.map((value) => value + 0);

const close = (actual: number, expected: number, tolerance = 1e-3): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected} ± ${tolerance}`);

test('a face of a box is its two triangles, and is described in numbers', async () => {
  const mesh = await meshOf(dir, 'box.scad', 'translate([1, 2, 3]) cube([10, 20, 30]);');
  assert.equal(mesh.count, 12);
  const top = faceAt(
    mesh,
    pick(mesh, (normal) => normal[2] > 0.9),
  );
  assert.equal(top.length, 2);
  const face = describeFace(mesh, top);
  assert.equal(face.kind, 'flat');
  close(face.area, 200);
  assert.deepEqual(face.normal, [0, 0, 1]);
  assert.deepEqual(face.min, [1, 2, 33]);
  assert.deepEqual(face.max, [11, 22, 33]);
  assert.deepEqual(
    face.center.map((value) => Math.round(value * 1000) / 1000),
    [6, 12, 33],
  );
  assert.equal(face.triangles, 2);
});

test('the wall of a cylinder is one curved surface; its ends are flat faces', async () => {
  const mesh = await meshOf(dir, 'cylinder.scad', 'cylinder(h = 10, d = 10, $fn = 48);');
  const wall = describeFace(
    mesh,
    faceAt(
      mesh,
      pick(mesh, (normal) => Math.abs(normal[2]) < 0.1),
    ),
  );
  assert.equal(wall.kind, 'curved');
  assert.equal(wall.triangles, 96);
  close(wall.area, 48 * 2 * 5 * Math.sin(Math.PI / 48) * 10);
  assert.deepEqual([wall.min[2], wall.max[2]], [0, 10]);
  const top = describeFace(
    mesh,
    faceAt(
      mesh,
      pick(mesh, (normal) => normal[2] > 0.9),
    ),
  );
  assert.equal(top.kind, 'flat');
  close(top.area, 24 * 25 * Math.sin((2 * Math.PI) / 48));
  assert.deepEqual([top.min[2], top.max[2]], [10, 10]);
});

test('a large flat face does not run into the rounded edge next to it', async () => {
  const mesh = await meshOf(
    dir,
    'rounded.scad',
    'hull() for (x = [2, 28], y = [2, 18]) translate([x, y, 0]) cylinder(h = 10, r = 2, $fn = 32);',
  );
  // The front: between the two corners, 26 mm wide and 10 mm high.
  const front = describeFace(
    mesh,
    faceAt(
      mesh,
      pick(mesh, (normal) => normal[1] < -0.999),
    ),
  );
  assert.equal(front.kind, 'flat');
  close(front.area, 260);
  assert.deepEqual([front.min[0], front.max[0]], [2, 28]);
  // One corner: a quarter of a 32-sided cylinder.
  const corner = describeFace(
    mesh,
    faceAt(
      mesh,
      pick(
        mesh,
        (normal, middle) => normal[0] < -0.5 && normal[1] < -0.5 && Math.abs(normal[2]) < 0.1 && middle[0] < 2,
      ),
    ),
  );
  assert.equal(corner.kind, 'curved');
  assert.equal(corner.triangles, 16);
  close(corner.area, 8 * 2 * 2 * Math.sin(Math.PI / 32) * 10);
});

test('each side of a V-shaped notch is a face of its own', async () => {
  const mesh = await meshOf(
    dir,
    'notch.scad',
    // A block seen from the front, with a V cut into its top, 8 mm wide and 5 mm deep.
    'translate([0, 10, 0]) rotate([90, 0, 0]) linear_extrude(10) polygon([[0, 0], [20, 0], [20, 10], [14, 10], [10, 5], [6, 10], [0, 10]]);',
  );
  // The two sloped sides of the notch look up and towards each other.
  const sides = [-1, 1].map((sign) =>
    describeFace(
      mesh,
      faceAt(
        mesh,
        pick(mesh, (normal) => normal[2] > 0.3 && normal[0] * sign > 0.3),
      ),
    ),
  );
  for (const side of sides) {
    assert.equal(side.kind, 'flat');
    assert.deepEqual([side.min[1], side.max[1]], [0, 10]);
    assert.ok(side.max[2] <= 10 && side.min[2] >= 5);
  }
  assert.notDeepEqual(sides[0].normal, sides[1].normal);
  close(sides[0].area, Math.hypot(4, 5) * 10);
  close(sides[1].area, Math.hypot(4, 5) * 10);
  // The top of the block is split in two by the notch; a mark is on the half that was clicked.
  const left = describeFace(
    mesh,
    faceAt(
      mesh,
      pick(mesh, (normal, middle) => normal[2] > 0.999 && middle[0] < 5),
    ),
  );
  assert.equal(left.kind, 'flat');
  assert.ok(left.max[0] < 10, 'the left half ends at the notch');
});

test('a sphere is one curved surface', async () => {
  const mesh = await meshOf(dir, 'sphere.scad', 'sphere(5, $fn = 24);');
  const all = faceAt(
    mesh,
    pick(mesh, (normal) => normal[0] > 0.9),
  );
  assert.equal(all.length, mesh.count);
  assert.equal(describeFace(mesh, all).kind, 'curved');
});

test('the nearest triangle is looked for among those that face the same way', async () => {
  const mesh = await meshOf(dir, 'near.scad', 'cube(10);');
  const onTop = nearestTriangle(mesh, [3, 4, 10], [0, 0, 1]);
  assert.ok(onTop);
  close(onTop.distance, 0, 1e-6);
  assert.deepEqual(plain(triangleNormal(mesh, onTop.triangle)), [0, 0, 1]);
  // 0.3 mm above the top, right at the edge: the side wall is as near, but it faces another way.
  const above = nearestTriangle(mesh, [10, 4, 10.3], [0, 0, 1]);
  assert.ok(above);
  close(above.distance, 0.3, 1e-5);
  assert.deepEqual(plain(triangleNormal(mesh, above.triangle)), [0, 0, 1]);
  // Beside the box, the nearest top triangle is a corner away.
  const beside = nearestTriangle(mesh, [13, 14, 10], [0, 0, 1]);
  assert.ok(beside);
  close(beside.distance, 5, 1e-5);
  assert.equal(nearestTriangle(mesh, [0, 0, 0], [0.6, 0.6, 0.53]), null, 'a box has no face looking diagonally');
});

test('a mesh with holes and with triangles of no area is handled', () => {
  // Two triangles that share an edge, one sliver without area, one loose triangle elsewhere.
  const positions = new Float32Array([
    ...[0, 0, 0, 1, 0, 0, 0, 1, 0],
    ...[1, 0, 0, 1, 1, 0, 0, 1, 0],
    ...[0, 0, 0, 1, 0, 0, 2, 0, 0],
    ...[5, 5, 5, 6, 5, 5, 5, 5, 6],
  ]);
  const mesh = buildTopology(positions);
  assert.equal(mesh.count, 4);
  assert.deepEqual([...faceAt(mesh, 0)], [0, 1]);
  assert.deepEqual([...faceAt(mesh, 3)], [3]);
  assert.equal(describeFace(mesh, faceAt(mesh, 0)).area, 1);
  assert.deepEqual([...faceAt(mesh, 99)], []);
  assert.deepEqual([...faceAt(mesh, -1)], []);
});
