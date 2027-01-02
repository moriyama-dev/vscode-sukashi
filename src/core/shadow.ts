// What a piece covers on the bed, seen from above: its true shape with its
// holes, not the box or the hull around it. Only the picture of a plate uses
// it; placing the pieces goes by their hulls.
//
// The triangles are painted on a fine grid, and the edge of what was painted
// is followed and straightened.

import { type Point, type Turn, turnPoint } from './pieces';

/** The width of a grid cell in mm, for pieces of the usual size. */
const CELL = 0.5;
/** The most cells along the longer side: larger pieces get a coarser grid. */
const MAX_CELLS = 640;
/** How far a straightened edge may leave the painted one, in cells: the steps of a slanted edge are up to 1.42 deep. */
const SLACK = 1.5;
/** Less than this into a cell is not in it, in cells: the numbers of a mesh are not exact. */
const EDGE = 1e-3;
/** Loops smaller than this are specks of the grid, in cells. */
const SPECK = 3;

/** The part of a closed loop between two of its points, straightened (Douglas and Peucker). */
function straighten(loop: Point[], from: number, to: number, keep: boolean[]): void {
  const [ax, ay] = loop[from];
  const [bx, by] = loop[to];
  const length = Math.hypot(bx - ax, by - ay) || 1;
  let far = -1;
  let most = SLACK;
  for (let i = from + 1; i < to; i++) {
    const away = Math.abs((loop[i][0] - ax) * (by - ay) - (loop[i][1] - ay) * (bx - ax)) / length;
    if (away > most) {
      most = away;
      far = i;
    }
  }
  if (far >= 0) {
    keep[far] = true;
    straighten(loop, from, far, keep);
    straighten(loop, far, to, keep);
  }
}

/**
 * The outlines of a piece after `turn`, seen from above, around the middle of its box:
 * loops of points in mm. A loop inside another one is a hole (even-odd).
 */
export function shadow(positions: Float32Array, turn: Turn): Point[][] {
  const flat = new Float64Array((positions.length / 3) * 2);
  const min = [Infinity, Infinity];
  const max = [-Infinity, -Infinity];
  for (let i = 0, k = 0; i < positions.length; i += 3, k += 2) {
    const [x, y] = turnPoint(turn, positions[i], positions[i + 1], positions[i + 2]);
    flat[k] = x;
    flat[k + 1] = y;
    min[0] = Math.min(min[0], x);
    min[1] = Math.min(min[1], y);
    max[0] = Math.max(max[0], x);
    max[1] = Math.max(max[1], y);
  }
  if (!flat.length) {
    return [];
  }
  const cell = Math.max(CELL, Math.max(max[0] - min[0], max[1] - min[1]) / MAX_CELLS);
  // One empty cell all around, so that every edge of the shape has an outside.
  const columns = Math.ceil((max[0] - min[0]) / cell) + 2;
  const rows = Math.ceil((max[1] - min[1]) / cell) + 2;
  const filled = new Uint8Array(columns * rows);
  const gx = (x: number): number => (x - min[0]) / cell + 1;
  const gy = (y: number): number => (y - min[1]) / cell + 1;

  for (let t = 0; t < flat.length; t += 6) {
    const xs = [gx(flat[t]), gx(flat[t + 2]), gx(flat[t + 4])];
    const ys = [gy(flat[t + 1]), gy(flat[t + 3]), gy(flat[t + 5])];
    const area = (xs[1] - xs[0]) * (ys[2] - ys[0]) - (xs[2] - xs[0]) * (ys[1] - ys[0]);
    if (Math.abs(area) < 1e-9) {
      continue; // seen from its edge: its neighbours cover it
    }
    // A shape that ends on a grid line does not reach into the next cell.
    const first = Math.max(0, Math.floor(Math.min(...ys) + EDGE));
    const last = Math.min(rows - 1, Math.max(first, Math.ceil(Math.max(...ys) - EDGE) - 1));
    for (let row = first; row <= last; row++) {
      // Everything of the triangle that lies in this row of cells.
      let [left, right] = [Infinity, -Infinity];
      for (let e = 0; e < 3; e++) {
        const [x0, y0, x1, y1] = [xs[e], ys[e], xs[(e + 1) % 3], ys[(e + 1) % 3]];
        const low = Math.max(row, Math.min(y0, y1));
        const high = Math.min(row + 1, Math.max(y0, y1));
        if (low > high) {
          continue;
        }
        for (const y of [low, high]) {
          const x = y1 === y0 ? x0 : x0 + ((y - y0) / (y1 - y0)) * (x1 - x0);
          left = Math.min(left, x, y1 === y0 ? x1 : x);
          right = Math.max(right, x, y1 === y0 ? x1 : x);
        }
      }
      if (left > right) {
        continue;
      }
      const from = Math.max(0, Math.floor(left + EDGE));
      const to = Math.min(columns - 1, Math.ceil(right - EDGE) - 1);
      filled.fill(1, row * columns + from, row * columns + Math.max(from, to) + 1);
    }
  }

  // The sides between a filled cell and an empty one, each with the filled cell on its left.
  const corners = columns + 1;
  const next = new Map<number, number[]>();
  const side = (x0: number, y0: number, x1: number, y1: number): void => {
    const key = y0 * corners + x0;
    const ends = next.get(key);
    if (ends) {
      ends.push(y1 * corners + x1);
    } else {
      next.set(key, [y1 * corners + x1]);
    }
  };
  const at = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= columns || y >= rows ? 0 : filled[y * columns + x];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      if (!filled[y * columns + x]) {
        continue;
      }
      if (!at(x, y - 1)) {
        side(x, y, x + 1, y);
      }
      if (!at(x + 1, y)) {
        side(x + 1, y, x + 1, y + 1);
      }
      if (!at(x, y + 1)) {
        side(x + 1, y + 1, x, y + 1);
      }
      if (!at(x - 1, y)) {
        side(x, y + 1, x, y);
      }
    }
  }

  const middle = [(max[0] - min[0]) / 2 / cell + 1, (max[1] - min[1]) / 2 / cell + 1];
  const loops: Point[][] = [];
  for (const start of next.keys()) {
    for (let ends = next.get(start); ends?.length; ends = next.get(start)) {
      const loop: Point[] = [];
      let corner = start;
      do {
        loop.push([corner % corners, Math.floor(corner / corners)]);
        const onward = next.get(corner);
        if (!onward?.length) {
          break;
        }
        corner = onward.pop() as number;
      } while (corner !== start);
      let twice = 0;
      loop.forEach(([x, y], i) => {
        const [nx, ny] = loop[(i + 1) % loop.length];
        twice += x * ny - nx * y;
      });
      if (loop.length < 4 || Math.abs(twice) / 2 < SPECK) {
        continue;
      }
      // Straighten between two true corners: the point furthest from where the loop began, and the one furthest from that.
      const furthest = (from: Point): number =>
        loop.reduce(
          (best, [x, y], i) =>
            Math.hypot(x - from[0], y - from[1]) > Math.hypot(loop[best][0] - from[0], loop[best][1] - from[1])
              ? i
              : best,
          0,
        );
      const begin = furthest(loop[0]);
      loop.push(...loop.splice(0, begin));
      const far = furthest(loop[0]);
      const closed = [...loop, loop[0]];
      const keep = closed.map(() => false);
      keep[0] = keep[far] = true;
      straighten(closed, 0, far, keep);
      straighten(closed, far, closed.length - 1, keep);
      const kept = loop.filter((_, i) => keep[i]);
      if (kept.length >= 3) {
        loops.push(kept.map(([x, y]) => [(x - middle[0]) * cell, (y - middle[1]) * cell]));
      }
    }
  }
  return loops;
}
