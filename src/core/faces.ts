// Finds the faces of a triangle mesh.
//
// A part comes out of OpenSCAD as a bag of triangles. A person sees faces: the
// flat top of a box, the sloped side of a notch, the wall of a hole. This
// module works out which triangles make up the face that somebody pointed at,
// so that the face can be given a name and described in numbers.
//
// 1. Triangles that share an edge and look the same way form a flat region.
// 2. A face is one flat region, plus the flat regions next to it that
//    continue it smoothly and are about as large. That keeps the strips of a
//    cylinder together (they are all the same size) without letting a large
//    flat face run into the rounded edge beside it (much smaller strips).

import type { FaceInfo, Vec3 } from '../shared/protocol';

/** Neighbours that differ by less than this are the same flat region. */
const FLAT_COS = Math.cos((1 * Math.PI) / 180);
/** Neighbours that differ by less than this continue each other smoothly (a 12-sided cylinder turns 30° per side). */
const SMOOTH_COS = Math.cos((31 * Math.PI) / 180);
/** How different in size two regions may be and still belong to one curved surface. */
const SIZE_RATIO = 4;
/** A face whose triangles all look within this angle of the average is called flat. */
const FLAT_FACE_COS = Math.cos((3 * Math.PI) / 180);

export interface Topology {
  /** Nine numbers per triangle, as in the STL file. */
  positions: Float32Array;
  count: number;
  /** Unit normal of each triangle (zero for a triangle without area). */
  normals: Float32Array;
  areas: Float32Array;
  /** For each of a triangle's three edges, the triangle on the other side, or -1. */
  neighbors: Int32Array;
  /** The flat region each triangle is in. */
  region: Int32Array;
  regionArea: Float64Array;
  regionTriangles: number[][];
}

/** The vertex positions of a binary STL file, nine numbers per triangle. */
export function parseStl(data: Uint8Array): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = data.byteLength >= 84 ? view.getUint32(80, true) : 0;
  if (data.byteLength < 84 + count * 50) {
    throw new Error('Not a binary STL file.');
  }
  const positions = new Float32Array(count * 9);
  let offset = 84;
  for (let i = 0; i < count; i++) {
    offset += 12; // the facet normal; it is worked out from the corners instead
    for (let k = 0; k < 9; k++) {
      positions[i * 9 + k] = view.getFloat32(offset, true);
      offset += 4;
    }
    offset += 2;
  }
  return positions;
}

/**
 * Gives corners at the same place the same number: one number per corner, and how many there are.
 * The engine writes shared corners with identical bits, so the bits are the key (-0 counts as 0).
 */
export function weld(positions: Float32Array): { vertex: Int32Array; total: number } {
  const corners = Math.floor(positions.length / 9) * 3;
  const bits = new Uint32Array(new Float32Array(positions.map((value) => (value === 0 ? 0 : value))).buffer);
  const vertexOf = new Map<string, number>();
  const vertex = new Int32Array(corners);
  for (let i = 0; i < corners; i++) {
    const key = `${bits[i * 3]},${bits[i * 3 + 1]},${bits[i * 3 + 2]}`;
    let id = vertexOf.get(key);
    if (id === undefined) {
      id = vertexOf.size;
      vertexOf.set(key, id);
    }
    vertex[i] = id;
  }
  return { vertex, total: vertexOf.size };
}

export function buildTopology(positions: Float32Array): Topology {
  const count = Math.floor(positions.length / 9);
  const normals = new Float32Array(count * 3);
  const areas = new Float32Array(count);
  for (let t = 0; t < count; t++) {
    const o = t * 9;
    const ux = positions[o + 3] - positions[o];
    const uy = positions[o + 4] - positions[o + 1];
    const uz = positions[o + 5] - positions[o + 2];
    const vx = positions[o + 6] - positions[o];
    const vy = positions[o + 7] - positions[o + 1];
    const vz = positions[o + 8] - positions[o + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    areas[t] = length / 2;
    if (length > 0) {
      normals[t * 3] = nx / length;
      normals[t * 3 + 1] = ny / length;
      normals[t * 3 + 2] = nz / length;
    }
  }

  const { vertex, total } = weld(positions);

  // Two triangles are neighbours when they share an edge.
  const neighbors = new Int32Array(count * 3).fill(-1);
  const open = new Map<number, number>(); // edge -> triangle * 3 + side, waiting for its other triangle
  for (let t = 0; t < count; t++) {
    if (areas[t] === 0) {
      continue;
    }
    for (let k = 0; k < 3; k++) {
      const a = vertex[t * 3 + k];
      const b = vertex[t * 3 + ((k + 1) % 3)];
      if (a === b) {
        continue;
      }
      const edge = Math.min(a, b) * total + Math.max(a, b);
      const other = open.get(edge);
      if (other === undefined) {
        open.set(edge, t * 3 + k);
      } else {
        open.delete(edge);
        neighbors[t * 3 + k] = Math.floor(other / 3);
        neighbors[other] = t;
      }
    }
  }

  // Flat regions: union of neighbours that look the same way.
  const parent = new Int32Array(count);
  for (let t = 0; t < count; t++) {
    parent[t] = t;
  }
  const find = (t: number): number => {
    let root = t;
    while (parent[root] !== root) {
      root = parent[root];
    }
    while (parent[t] !== root) {
      const next = parent[t];
      parent[t] = root;
      t = next;
    }
    return root;
  };
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      const other = neighbors[t * 3 + k];
      if (other > t && dot(normals, t, other) >= FLAT_COS) {
        const a = find(t);
        const b = find(other);
        if (a !== b) {
          parent[b] = a;
        }
      }
    }
  }
  const region = new Int32Array(count);
  const regionOfRoot = new Map<number, number>();
  const regionTriangles: number[][] = [];
  for (let t = 0; t < count; t++) {
    const root = find(t);
    let id = regionOfRoot.get(root);
    if (id === undefined) {
      id = regionTriangles.length;
      regionOfRoot.set(root, id);
      regionTriangles.push([]);
    }
    region[t] = id;
    regionTriangles[id].push(t);
  }
  const regionArea = new Float64Array(regionTriangles.length);
  for (let t = 0; t < count; t++) {
    regionArea[region[t]] += areas[t];
  }
  return { positions, count, normals, areas, neighbors, region, regionArea, regionTriangles };
}

function dot(normals: Float32Array, a: number, b: number): number {
  return (
    normals[a * 3] * normals[b * 3] + normals[a * 3 + 1] * normals[b * 3 + 1] + normals[a * 3 + 2] * normals[b * 3 + 2]
  );
}

/** The triangles of the face that the given triangle belongs to, in ascending order. */
export function faceAt(topology: Topology, triangle: number): Uint32Array {
  const { neighbors, region, regionArea, regionTriangles, normals } = topology;
  if (!Number.isInteger(triangle) || triangle < 0 || triangle >= topology.count) {
    return new Uint32Array();
  }
  const taken = new Set<number>([region[triangle]]);
  const queue = [region[triangle]];
  while (queue.length) {
    const current = queue.pop() as number;
    for (const t of regionTriangles[current]) {
      for (let k = 0; k < 3; k++) {
        const other = neighbors[t * 3 + k];
        if (other < 0) {
          continue;
        }
        const next = region[other];
        if (taken.has(next) || dot(normals, t, other) < SMOOTH_COS) {
          continue;
        }
        const ratio = regionArea[current] / regionArea[next];
        if (ratio <= SIZE_RATIO && ratio >= 1 / SIZE_RATIO) {
          taken.add(next);
          queue.push(next);
        }
      }
    }
  }
  let size = 0;
  for (const id of taken) {
    size += regionTriangles[id].length;
  }
  const triangles = new Uint32Array(size);
  let at = 0;
  for (const id of taken) {
    triangles.set(regionTriangles[id], at);
    at += regionTriangles[id].length;
  }
  return triangles.sort();
}

export function describeFace(topology: Topology, triangles: Uint32Array): FaceInfo {
  const { positions, normals, areas } = topology;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const center: Vec3 = [0, 0, 0];
  const normal: Vec3 = [0, 0, 0];
  let area = 0;
  for (const t of triangles) {
    const weight = areas[t];
    area += weight;
    for (let axis = 0; axis < 3; axis++) {
      const a = positions[t * 9 + axis];
      const b = positions[t * 9 + 3 + axis];
      const c = positions[t * 9 + 6 + axis];
      min[axis] = Math.min(min[axis], a, b, c);
      max[axis] = Math.max(max[axis], a, b, c);
      center[axis] += ((a + b + c) / 3) * weight;
      normal[axis] += normals[t * 3 + axis] * weight;
    }
  }
  const length = Math.hypot(normal[0], normal[1], normal[2]);
  for (let axis = 0; axis < 3; axis++) {
    center[axis] = area > 0 ? center[axis] / area : 0;
    normal[axis] = length > 0 ? normal[axis] / length : 0;
  }
  let flat = length > 0;
  for (const t of triangles) {
    if (
      areas[t] > 0 &&
      normals[t * 3] * normal[0] + normals[t * 3 + 1] * normal[1] + normals[t * 3 + 2] * normal[2] < FLAT_FACE_COS
    ) {
      flat = false;
      break;
    }
  }
  return { kind: flat ? 'flat' : 'curved', area, center, min, max, normal, triangles: triangles.length };
}

export function triangleNormal(topology: Topology, triangle: number): Vec3 {
  return [topology.normals[triangle * 3], topology.normals[triangle * 3 + 1], topology.normals[triangle * 3 + 2]];
}

/**
 * The triangle nearest to a point, among those that look roughly the way
 * `normal` does. Returns null for a mesh without such a triangle.
 */
export function nearestTriangle(
  topology: Topology,
  point: Vec3,
  normal: Vec3,
): { triangle: number; distance: number } | null {
  const { positions, normals, areas, count } = topology;
  let best = -1;
  let bestSquared = Infinity;
  for (let t = 0; t < count; t++) {
    if (areas[t] === 0) {
      continue;
    }
    if (normals[t * 3] * normal[0] + normals[t * 3 + 1] * normal[1] + normals[t * 3 + 2] * normal[2] < SMOOTH_COS) {
      continue;
    }
    const squared = squaredDistanceToTriangle(positions, t * 9, point);
    if (squared < bestSquared) {
      bestSquared = squared;
      best = t;
    }
  }
  return best < 0 ? null : { triangle: best, distance: Math.sqrt(bestSquared) };
}

// Closest point on a triangle (Ericson, Real-Time Collision Detection, 5.1.5).
function squaredDistanceToTriangle(p: Float32Array, o: number, point: Vec3): number {
  const ax = p[o];
  const ay = p[o + 1];
  const az = p[o + 2];
  const abx = p[o + 3] - ax;
  const aby = p[o + 4] - ay;
  const abz = p[o + 5] - az;
  const acx = p[o + 6] - ax;
  const acy = p[o + 7] - ay;
  const acz = p[o + 8] - az;
  const apx = point[0] - ax;
  const apy = point[1] - ay;
  const apz = point[2] - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u: number; // weight of b
  let v: number; // weight of c
  if (d1 <= 0 && d2 <= 0) {
    u = 0;
    v = 0;
  } else {
    const bpx = apx - abx;
    const bpy = apy - aby;
    const bpz = apz - abz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = apx - acx;
    const cpy = apy - acy;
    const cpz = apz - acz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) {
      u = 1;
      v = 0;
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      u = d1 / (d1 - d3);
      v = 0;
    } else if (d6 >= 0 && d5 <= d6) {
      u = 0;
      v = 1;
    } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      u = 0;
      v = d2 / (d2 - d6);
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      v = (d4 - d3) / (d4 - d3 + (d5 - d6));
      u = 1 - v;
    } else {
      const sum = va + vb + vc;
      u = vb / sum;
      v = vc / sum;
    }
  }
  const dx = apx - (abx * u + acx * v);
  const dy = apy - (aby * u + acy * v);
  const dz = apz - (abz * u + acz * v);
  return dx * dx + dy * dy + dz * dz;
}
