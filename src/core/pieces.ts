// Makes the parts of a model ready to lie on a print bed: takes shapes that do
// not touch apart, finds the side each one lies on best, and turns it so that
// it needs little room. Only the placing changes; the shape itself never does.

import { weld } from './faces';

/** A turn in space: nine numbers, row by row. */
export type Turn = number[];
export type Point = [x: number, y: number];
export type Size = [width: number, depth: number, height: number];

/** One way a piece can stand on the bed. */
export interface Pose {
  turn: Turn;
  size: Size;
  /** The outline seen from above (its convex hull), around the middle of the piece. */
  outline: Point[];
}

/** Boxes closer than this count as touching, in mm. */
const TOUCH = 0.05;
/** A part that falls into more shapes than this is a pattern, and stays as it is. */
const MAX_PIECES = 100;
/** A part no thicker than this is a label or an inlay: its letters belong together, in mm. */
export const LABEL = 5;
/** How many sides of a piece are tried as its underside. */
const MAX_SIDES = 16;
/** Triangles that look this far down hang in the air: everything flatter than 45°, with a little to spare. */
const OVERHANG_COS = 0.72;
/** Looking the same way: within 1°. */
const SAME_COS = Math.cos(Math.PI / 180);
/** How much worse the modelled position may be and still be kept: it was often chosen for printing. */
const KEEP = 0.03;
const OUTLINE_POINTS = 96;

export const UPRIGHT: Turn = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * The shapes of a part that do not touch each other, as triangles of their own, always in the same order.
 * Shapes whose boxes meet stay together: one may sit inside the other, like a hollow or the links of a chain.
 */
export function splitPieces(positions: Float32Array): Float32Array[] {
  const count = Math.floor(positions.length / 9);
  const { vertex, total } = weld(positions);
  const parent = Int32Array.from({ length: total }, (_, i) => i);
  const find = (v: number): number => {
    while (parent[v] !== v) {
      parent[v] = parent[parent[v]];
      v = parent[v];
    }
    return v;
  };
  for (let t = 0; t < count; t++) {
    const a = find(vertex[t * 3]);
    parent[find(vertex[t * 3 + 1])] = a;
    parent[find(vertex[t * 3 + 2])] = a;
  }

  const shapes = new Map<number, { triangles: number[]; min: number[]; max: number[] }>();
  for (let t = 0; t < count; t++) {
    const root = find(vertex[t * 3]);
    let shape = shapes.get(root);
    if (!shape) {
      shape = { triangles: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      shapes.set(root, shape);
    }
    shape.triangles.push(t);
    for (let k = 0; k < 9; k++) {
      const value = positions[t * 9 + k];
      shape.min[k % 3] = Math.min(shape.min[k % 3], value);
      shape.max[k % 3] = Math.max(shape.max[k % 3], value);
    }
  }
  const all = [...shapes.values()];
  if (all.length < 2 || all.length > MAX_PIECES) {
    return [positions];
  }

  const group = all.map((_, i) => i);
  const top = (i: number): number => (group[i] === i ? i : top(group[i]));
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if ([0, 1, 2].every((k) => all[i].min[k] < all[j].max[k] + TOUCH && all[j].min[k] < all[i].max[k] + TOUCH)) {
        const [a, b] = [top(i), top(j)];
        group[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  const joined = new Map<number, number[]>();
  all.forEach((shape, i) => {
    const key = top(i);
    joined.set(key, (joined.get(key) ?? []).concat(shape.triangles));
  });
  return [...joined.values()].map((triangles) => {
    const piece = new Float32Array(triangles.length * 9);
    triangles.forEach((t, i) => piece.set(positions.subarray(t * 9, t * 9 + 9), i * 9));
    return piece;
  });
}

/** Whether a part is so thin that the shapes in it are most likely letters or a pattern. */
export function isLabel(positions: Float32Array): boolean {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  positions.forEach((value, i) => {
    min[i % 3] = Math.min(min[i % 3], value);
    max[i % 3] = Math.max(max[i % 3], value);
  });
  return Math.min(...max.map((value, k) => value - min[k])) <= LABEL;
}

export function turnPoint(turn: Turn, x: number, y: number, z: number): [number, number, number] {
  return [
    turn[0] * x + turn[1] * y + turn[2] * z,
    turn[3] * x + turn[4] * y + turn[5] * z,
    turn[6] * x + turn[7] * y + turn[8] * z,
  ];
}

/** First `turn`, then a turn around the upright axis. */
export function spin(turn: Turn, cos: number, sin: number): Turn {
  const [a, b, c, d, e, f, g, h, i] = turn;
  return [cos * a - sin * d, cos * b - sin * e, cos * c - sin * f, sin * a + cos * d, sin * b + cos * e, sin * c + cos * f, g, h, i]; // prettier-ignore
}

/** The turn that makes the unit vector n look straight down. */
function turnDown([x, y, z]: number[]): Turn {
  if (z < -1 + 1e-9) {
    return UPRIGHT;
  }
  if (z > 1 - 1e-9) {
    return [1, 0, 0, 0, -1, 0, 0, 0, -1];
  }
  // Around the axis that is square to both n and "down", by the angle between them (Rodrigues).
  const cos = -z;
  const k = 1 / (1 + cos);
  const [ax, ay] = [-y, x];
  return [cos + ax * ax * k, ax * ay * k, ay, ax * ay * k, cos + ay * ay * k, -ax, -ay, ax, cos];
}

/** The convex hull of points in the plane, counter-clockwise. */
export function hull(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Point[]): Point[] => {
    const chain: Point[] = [];
    for (const p of list) {
      while (chain.length > 1) {
        const [a, b] = [chain[chain.length - 2], chain[chain.length - 1]];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 1e-9) {
          break;
        }
        chain.pop();
      }
      chain.push(p);
    }
    chain.pop();
    return chain;
  };
  const around = [...half(sorted), ...half(sorted.reverse())];
  return around.length ? around : sorted.slice(0, 1);
}

interface Extent {
  min: Point;
  max: Point;
}

function extent(points: Point[], cos = 1, sin = 0): Extent {
  const min: Point = [Infinity, Infinity];
  const max: Point = [-Infinity, -Infinity];
  for (const [x, y] of points) {
    const u = cos * x - sin * y;
    const v = sin * x + cos * y;
    min[0] = Math.min(min[0], u);
    max[0] = Math.max(max[0], u);
    min[1] = Math.min(min[1], v);
    max[1] = Math.max(max[1], v);
  }
  return { min, max };
}

/** Turns a footprint around the upright axis so that it fits and needs little room. */
function bestSpin(around: Point[], fits: (width: number, depth: number) => boolean): number | null {
  const angles = [0];
  if (around.length <= 360) {
    around.forEach((p, i) => {
      const q = around[(i + 1) % around.length];
      angles.push(-Math.atan2(q[1] - p[1], q[0] - p[0]));
    });
  }
  for (let degrees = 1; degrees < 180; degrees++) {
    angles.push((degrees * Math.PI) / 180);
  }
  let best: { angle: number; area: number } | null = null;
  for (const angle of angles) {
    const { min, max } = extent(around, Math.cos(angle), Math.sin(angle));
    const [width, depth] = [max[0] - min[0], max[1] - min[1]];
    // The position it was modelled in (the first one) stays unless another one is clearly smaller.
    if (fits(width, depth) && (!best || width * depth < best.area * (best.angle === 0 ? 0.98 : 1 - 1e-6))) {
      best = { angle, area: width * depth };
    }
  }
  return best?.angle ?? null;
}

/** The directions that large parts of the surface look in, the largest first. */
function sides(normals: Float64Array, areas: Float64Array): number[][] {
  const coarse = new Map<string, { sum: number[]; area: number }>();
  for (let t = 0; t < areas.length; t++) {
    if (areas[t] === 0) {
      continue;
    }
    const n = [normals[t * 3], normals[t * 3 + 1], normals[t * 3 + 2]];
    const key = n.map((value) => Math.round(value * 200)).join();
    const entry = coarse.get(key) ?? { sum: [0, 0, 0], area: 0 };
    entry.area += areas[t];
    n.forEach((value, k) => (entry.sum[k] += value * areas[t]));
    coarse.set(key, entry);
  }
  const found: number[][] = [];
  for (const { sum } of [...coarse.values()].sort((a, b) => b.area - a.area)) {
    const length = Math.hypot(...sum);
    const n = sum.map((value) => value / length);
    if (!found.some((other) => other[0] * n[0] + other[1] * n[1] + other[2] * n[2] > SAME_COS)) {
      found.push(n);
      if (found.length === MAX_SIDES) {
        break;
      }
    }
  }
  return found;
}

/**
 * How a piece is best put on the bed, or null when it does not fit in any way that was tried.
 * With `layFlat` every large flat side is tried as the underside; otherwise the piece stands as it was modelled.
 */
export function bestPose(
  positions: Float32Array,
  layFlat: boolean,
  fits: (width: number, depth: number, height: number) => boolean,
): Pose | null {
  const count = Math.floor(positions.length / 9);
  const normals = new Float64Array(count * 3);
  const areas = new Float64Array(count);
  let surface = 0;
  for (let t = 0; t < count; t++) {
    const p = positions.subarray(t * 9, t * 9 + 9);
    const [ux, uy, uz] = [p[3] - p[0], p[4] - p[1], p[5] - p[2]];
    const [vx, vy, vz] = [p[6] - p[0], p[7] - p[1], p[8] - p[2]];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.hypot(...n);
    if (length > 0) {
      n.forEach((value, k) => (normals[t * 3 + k] = value / length));
      areas[t] = length / 2;
      surface += areas[t];
    }
  }
  const { vertex, total } = weld(positions);
  const points = new Float64Array(total * 3);
  vertex.forEach((id, corner) => points.set(positions.subarray(corner * 3, corner * 3 + 3), id * 3));
  let reach = 0;
  for (let k = 0; k < 3; k++) {
    let [min, max] = [Infinity, -Infinity];
    for (let i = k; i < points.length; i += 3) {
      min = Math.min(min, points[i]);
      max = Math.max(max, points[i]);
    }
    reach = Math.hypot(reach, max - min);
  }

  const DOWN = [0, 0, -1];
  const cost = (n: number[]): number => {
    let [lowest, highest] = [-Infinity, Infinity]; // along n, which will look down
    for (let i = 0; i < points.length; i += 3) {
      const along = points[i] * n[0] + points[i + 1] * n[1] + points[i + 2] * n[2];
      lowest = Math.max(lowest, along);
      highest = Math.min(highest, along);
    }
    let contact = 0;
    let hanging = 0;
    for (let t = 0; t < count; t++) {
      const facing = normals[t * 3] * n[0] + normals[t * 3 + 1] * n[1] + normals[t * 3 + 2] * n[2];
      if (facing < OVERHANG_COS) {
        continue;
      }
      let depth = 0;
      for (let k = 0; k < 9; k++) {
        depth += (positions[t * 9 + k] * n[k % 3]) / 3;
      }
      if (facing > SAME_COS && lowest - depth < TOUCH) {
        contact += areas[t];
      } else {
        hanging += areas[t] * facing;
      }
    }
    return (2 * hanging - contact) / surface + (0.5 * (lowest - highest)) / (reach || 1) - 0.005 * -n[2];
  };

  const tried = [DOWN, ...(layFlat ? sides(normals, areas) : [])].map((n) => ({ n, cost: layFlat ? cost(n) : 0 }));
  tried[0].cost -= KEEP;
  tried.sort((a, b) => a.cost - b.cost);

  for (const { n } of tried) {
    const turn = turnDown(n);
    let [low, high] = [Infinity, -Infinity];
    const seen: Point[] = [];
    for (let i = 0; i < points.length; i += 3) {
      const [x, y, z] = turnPoint(turn, points[i], points[i + 1], points[i + 2]);
      seen.push([x, y]);
      low = Math.min(low, z);
      high = Math.max(high, z);
    }
    const height = high - low;
    const around = hull(seen);
    const angle = bestSpin(around, (width, depth) => fits(width, depth, height));
    if (angle === null) {
      continue;
    }
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    const { min, max } = extent(around, cos, sin);
    const middle = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
    const step = Math.max(1, around.length / OUTLINE_POINTS);
    const outline: Point[] = [];
    for (let i = 0; i < around.length; i += step) {
      const [x, y] = around[Math.floor(i)];
      outline.push([cos * x - sin * y - middle[0], sin * x + cos * y - middle[1]]);
    }
    return { turn: spin(turn, cos, sin), size: [max[0] - min[0], max[1] - min[1], height], outline };
  }
  return null;
}
