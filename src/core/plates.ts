// Places pieces on as few plates as it can find room on. Each plate is one
// print job. Pieces are packed by the rectangle they need, the largest first
// ("maximal rectangles"), and the finished group stands in the middle of the
// bed, because that is where Bambu Studio puts a file it is handed.

import type { Bed, Rect } from '../shared/printers';
import { type Point, type Pose, spin } from './pieces';

/** The distance between two pieces, in mm. */
export const GAP = 6;
/** What stays free at the edge of the bed, and what is enough when a piece needs the room. */
const MARGIN = 5;
const TIGHT = 1;
const EPS = 1e-3;

export interface Spot<T> {
  item: T;
  /** The pose after a possible quarter turn. */
  pose: Pose;
  /** Where the middle of the piece goes, in mm from the front left corner of the bed. */
  at: Point;
}

export interface Plate<T> {
  spots: Spot<T>[];
  /** True when the piece fits, but not in the middle of the bed: it has to be moved there by hand. */
  nudge: boolean;
}

/** Whether a block of this size fits at all: in the middle of the bed, or anywhere one nozzle reaches. */
export function fitsBed(bed: Bed): (width: number, depth: number, height: number) => boolean {
  const rooms = [
    bed.middle,
    ...bed.nozzles.map((reach) => ({
      width: reach.x1 - reach.x0,
      depth: reach.y1 - reach.y0,
      height: reach.height,
    })),
  ].map((room) => ({ ...room, width: room.width - 2 * TIGHT + EPS, depth: room.depth - 2 * TIGHT + EPS }));
  return (width, depth, height) =>
    rooms.some(
      (room) =>
        height <= room.height + EPS &&
        ((width <= room.width && depth <= room.depth) || (depth <= room.width && width <= room.depth)),
    );
}

function quarter(pose: Pose, turns: number): Pose {
  const [cos, sin] = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ][turns];
  const [width, depth, height] = pose.size;
  return {
    turn: spin(pose.turn, cos, sin),
    size: turns % 2 ? [depth, width, height] : pose.size,
    outline: pose.outline.map(([x, y]) => [cos * x - sin * y, sin * x + cos * y]),
  };
}

/** Whether a convex outline at a place reaches into a rectangle (separating axes). */
export function meets(outline: Point[], at: Point, rect: Rect): boolean {
  const shape = outline.map(([x, y]): Point => [x + at[0], y + at[1]]);
  const box: Point[] = [
    [rect.x0, rect.y0],
    [rect.x1, rect.y0],
    [rect.x1, rect.y1],
    [rect.x0, rect.y1],
  ];
  const axes: Point[] = [
    [1, 0],
    [0, 1],
    ...shape.map(([x, y], i): Point => {
      const [u, v] = shape[(i + 1) % shape.length];
      return [v - y, x - u];
    }),
  ];
  return axes.every(([ax, ay]) => {
    const along = (points: Point[]): [number, number] => {
      const values = points.map(([x, y]) => x * ax + y * ay);
      return [Math.min(...values), Math.max(...values)];
    };
    const [a0, a1] = along(shape);
    const [b0, b1] = along(box);
    return a0 < b1 - EPS * Math.hypot(ax, ay) && b0 < a1 - EPS * Math.hypot(ax, ay);
  });
}

interface Placed<T> {
  item: T;
  pose: Pose;
  /** The front left corner of the piece, in the plate's own coordinates. */
  x: number;
  y: number;
}

interface Open<T> {
  /** Room for the pieces with the gap added on two sides. */
  width: number;
  depth: number;
  height: number;
  free: Rect[];
  placed: Placed<T>[];
}

/** Where the pieces stand when the group is in the middle of the bed. */
function centred<T>(placed: Placed<T>[], bed: Bed): Spot<T>[] {
  const x0 = Math.min(...placed.map((p) => p.x));
  const y0 = Math.min(...placed.map((p) => p.y));
  const x1 = Math.max(...placed.map((p) => p.x + p.pose.size[0]));
  const y1 = Math.max(...placed.map((p) => p.y + p.pose.size[1]));
  const dx = bed.width / 2 - (x0 + x1) / 2;
  const dy = bed.depth / 2 - (y0 + y1) / 2;
  return placed.map(({ item, pose, x, y }) => ({
    item,
    pose,
    at: [x + pose.size[0] / 2 + dx, y + pose.size[1] / 2 + dy],
  }));
}

function inside(a: Rect, b: Rect): boolean {
  return a.x0 >= b.x0 - EPS && a.y0 >= b.y0 - EPS && a.x1 <= b.x1 + EPS && a.y1 <= b.y1 + EPS;
}

/** The free rectangles that are left when `used` is taken out. */
function cut(free: Rect[], used: Rect): Rect[] {
  const left: Rect[] = [];
  for (const rect of free) {
    if (used.x0 >= rect.x1 - EPS || used.x1 <= rect.x0 + EPS || used.y0 >= rect.y1 - EPS || used.y1 <= rect.y0 + EPS) {
      left.push(rect);
      continue;
    }
    if (used.x0 > rect.x0 + EPS) {
      left.push({ ...rect, x1: used.x0 });
    }
    if (used.x1 < rect.x1 - EPS) {
      left.push({ ...rect, x0: used.x1 });
    }
    if (used.y0 > rect.y0 + EPS) {
      left.push({ ...rect, y1: used.y0 });
    }
    if (used.y1 < rect.y1 - EPS) {
      left.push({ ...rect, y0: used.y1 });
    }
  }
  return left.filter((rect, i) => !left.some((other, j) => i !== j && inside(rect, other) && (!inside(other, rect) || j < i))); // prettier-ignore
}

function openPlate<T>(bed: Bed, margin: number): Open<T> {
  const width = bed.middle.width - 2 * margin + GAP;
  const depth = bed.middle.depth - 2 * margin + GAP;
  // What must stay empty, seen from the corner of this plate when it is used to its full width.
  const offX = (bed.width - bed.middle.width) / 2 + margin;
  const offY = (bed.depth - bed.middle.depth) / 2 + margin;
  let free: Rect[] = [{ x0: 0, y0: 0, x1: width, y1: depth }];
  for (const rect of bed.excluded) {
    free = cut(free, { x0: rect.x0 - offX, y0: rect.y0 - offY, x1: rect.x1 - offX, y1: rect.y1 - offY });
  }
  return { width, depth, height: bed.middle.height, free, placed: [] };
}

/** Puts a piece on a plate where it leaves the least over. Returns false when there is no room. */
function put<T>(plate: Open<T>, item: T, pose: Pose, bed: Bed): boolean {
  if (pose.size[2] > plate.height + EPS) {
    return false;
  }
  const spots: { x: number; y: number; pose: Pose; left: number }[] = [];
  for (const turns of bed.excluded.length ? [0, 1, 2, 3] : [0, 1]) {
    const turned = quarter(pose, turns);
    const [width, depth] = [turned.size[0] + GAP, turned.size[1] + GAP];
    for (const rect of plate.free) {
      const spareX = rect.x1 - rect.x0 - width;
      const spareY = rect.y1 - rect.y0 - depth;
      if (spareX >= -EPS && spareY >= -EPS) {
        spots.push({ x: rect.x0, y: rect.y0, pose: turned, left: Math.min(spareX, spareY) });
      }
    }
  }
  spots.sort((a, b) => a.left - b.left || a.y - b.y || a.x - b.x);
  for (const spot of spots) {
    const placed = [...plate.placed, { item, pose: spot.pose, x: spot.x, y: spot.y }];
    // The group moves when it grows, so every piece is looked at again.
    if (
      bed.excluded.length &&
      centred(placed, bed).some(({ pose: each, at }) => bed.excluded.some((rect) => meets(each.outline, at, rect)))
    ) {
      continue;
    }
    plate.placed = placed;
    plate.free = cut(plate.free, {
      x0: spot.x,
      y0: spot.y,
      x1: spot.x + spot.pose.size[0] + GAP,
      y1: spot.y + spot.pose.size[1] + GAP,
    });
    return true;
  }
  return false;
}

/** A place for a piece that does not fit in the middle: in a corner of what one nozzle reaches. */
function aside<T>(item: T, pose: Pose, bed: Bed): Plate<T> | null {
  for (const turns of [0, 1, 2, 3]) {
    const turned = quarter(pose, turns);
    const [width, depth, height] = turned.size;
    for (const reach of bed.nozzles) {
      const x0 = reach.x0 + TIGHT + width / 2;
      const x1 = reach.x1 - TIGHT - width / 2;
      const y0 = reach.y0 + TIGHT + depth / 2;
      const y1 = reach.y1 - TIGHT - depth / 2;
      if (height > reach.height + EPS || x0 > x1 + EPS || y0 > y1 + EPS) {
        continue;
      }
      for (const at of [
        [x1, y1],
        [x1, y0],
        [x0, y1],
        [x0, y0],
      ] as Point[]) {
        // prettier-ignore
        if (!bed.excluded.some((rect) => meets(turned.outline, at, rect))) {
          return { spots: [{ item, pose: turned, at }], nudge: true };
        }
      }
    }
  }
  return null;
}

/** Spreads the pieces over plates. What finds no place on an empty one comes back as `left`. */
export function packPlates<T>(pieces: { item: T; pose: Pose }[], bed: Bed): { plates: Plate<T>[]; left: T[] } {
  const area = ({ size }: Pose): number => size[0] * size[1];
  const sorted = [...pieces].sort((a, b) => area(b.pose) - area(a.pose)); // equal ones keep their order
  const open: Open<T>[] = [];
  const apart: Plate<T>[] = [];
  const left: T[] = [];
  for (const { item, pose } of sorted) {
    if (open.some((plate) => put(plate, item, pose, bed))) {
      continue;
    }
    const plate = [MARGIN, TIGHT]
      .map((margin) => openPlate<T>(bed, margin))
      .find((fresh) => put(fresh, item, pose, bed));
    if (plate) {
      open.push(plate);
      continue;
    }
    const alone = aside(item, pose, bed);
    if (alone) {
      apart.push(alone);
    } else {
      left.push(item);
    }
  }
  return {
    plates: [...open.map((plate) => ({ spots: centred(plate.placed, bed), nudge: false })), ...apart],
    left,
  };
}
