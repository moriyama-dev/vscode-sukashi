// Keeps the parts that are waiting to be printed, in jobs of one plate each.
//
// A print takes hours, so a list has to outlive the editor window, the next
// save of the model and the next start of the computer. It is therefore kept
// on disk, one folder per model, together with copies of the meshes: what was
// put on the list is what gets printed, whatever happens to the model later.

import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';

import { type Bed, bedOf, parsePrintSettings, type PrinterSize, type PrintSettings } from '../shared/printers';
import type { PrintList } from '../shared/protocol';
import { parseStl } from './faces';
import { bestPose, isLabel, LABEL, type Point, type Pose, splitPieces, type Turn } from './pieces';
import { fitsBed, packPlates, type Plate } from './plates';
import { shadow } from './shadow';
import { isRecord, type Log, readState, serial, stateWriter } from './state-file';
import { write3mf } from './three-mf';

const VERSION = 1;
const MAX_LISTS = 20;

/** A piece to print: a whole part (`piece` null), or one of the shapes it falls into. */
interface Source {
  part: string;
  hash: string;
  piece: number | null;
  name: string;
}

interface StoredPiece extends Source {
  size: PrinterSize;
  turn: Turn;
  at: Point;
  /** The hull it was placed by. */
  outline: Point[];
  /** What it covers on the bed: loops, holes among them. Lists of 0.4.1 and before have none until they are read. */
  shape?: Point[][];
}

interface StoredJob {
  id: string;
  nudge: boolean;
  sentAt: string | null;
  pieces: StoredPiece[];
}

interface Stored {
  version: number;
  model: string;
  /** What the jobs were worked out for. */
  settings: PrintSettings;
  parts: { name: string; hash: string }[];
  jobs: StoredJob[];
  tooBig: (Source & { size: PrinterSize })[];
}

/** What to print of a part that falls into `count` pieces. */
function piecesOf({ name, hash }: { name: string; hash: string }, count: number): Source[] {
  return Array.from({ length: count }, (_, i) => ({
    part: name,
    hash,
    piece: count > 1 ? i : null,
    name: count > 1 ? `${name} (${i + 1})` : name,
  }));
}

export interface PartMesh {
  name: string;
  hash: string;
  /** The STL file of the part. */
  mesh: string;
}

export interface PrintLists {
  /** The list of a model, worked out again for the given settings when they changed. */
  get(model: string, settings: PrintSettings): Promise<PrintList | null>;
  /** Makes a new list. The settings must name a printer. */
  make(model: string, parts: PartMesh[], settings: PrintSettings): Promise<PrintList>;
  /** The file for one job, and its place in the list (from 1). Null when there is no such job any more. */
  file(model: string, job: string): Promise<{ data: Buffer; number: number } | null>;
  sent(model: string, job: string): Promise<void>;
  clear(model: string): Promise<void>;
}

const sizeOf = (size: [number, number, number]): PrinterSize => ({ width: size[0], depth: size[1], height: size[2] });
const round = (value: number): number => Math.round(value * 100) / 100;

function sameSettings(a: PrintSettings, b: PrintSettings): boolean {
  return JSON.stringify([bedOf(a), a.layFlat, a.split]) === JSON.stringify([bedOf(b), b.layFlat, b.split]);
}

/** The size of a mesh as it was modelled. */
function extentOf(positions: Float32Array): PrinterSize {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  positions.forEach((value, i) => {
    min[i % 3] = Math.min(min[i % 3], value);
    max[i % 3] = Math.max(max[i % 3], value);
  });
  return { width: max[0] - min[0], depth: max[1] - min[1], height: max[2] - min[2] };
}

export function openPrintLists(root: string, log: Log = () => {}): PrintLists {
  const queue = serial();
  const folder = (model: string): string =>
    path.join(root, createHash('sha256').update(model).digest('hex').slice(0, 24));
  const meshFile = (model: string, hash: string): string => path.join(folder(model), `${hash}.stl`);

  async function load(model: string): Promise<Stored | null> {
    const found = await readState(path.join(folder(model), 'list.json'), log);
    if (!isRecord(found) || found.version !== VERSION || found.model !== model) {
      return null;
    }
    return { ...(found as unknown as Stored), settings: parsePrintSettings(found.settings) };
  }

  const save = (stored: Stored): Promise<void> =>
    stateWriter(path.join(folder(stored.model), 'list.json'), log).save(stored);

  /** Reads the meshes of a list, each once, and takes them apart where that is asked for. */
  function reader(model: string): {
    whole(hash: string): Promise<Float32Array>;
    pieces(hash: string): Promise<Float32Array[]>;
    mesh(source: Source): Promise<Float32Array>;
  } {
    const wholes = new Map<string, Promise<Float32Array>>();
    const apart = new Map<string, Promise<Float32Array[]>>();
    const whole = (hash: string): Promise<Float32Array> => {
      const known = wholes.get(hash) ?? readFile(meshFile(model, hash)).then(parseStl);
      wholes.set(hash, known);
      return known;
    };
    const pieces = (hash: string): Promise<Float32Array[]> => {
      const known = apart.get(hash) ?? whole(hash).then(splitPieces);
      apart.set(hash, known);
      return known;
    };
    return {
      whole,
      pieces,
      mesh: async ({ hash, piece }) => (piece === null ? whole(hash) : (await pieces(hash))[piece]),
    };
  }

  async function plan(
    model: string,
    sources: Source[],
    settings: PrintSettings,
    bed: Bed,
  ): Promise<Pick<Stored, 'jobs' | 'tooBig'>> {
    const read = reader(model);
    const fits = fitsBed(bed);
    const flat = (width: number, depth: number, height: number): boolean =>
      height <= LABEL + 0.01 && fits(width, depth, height);
    const ready: { item: Source; pose: Pose }[] = [];
    const tooBig: Stored['tooBig'] = [];
    const poses = new Map<string, Pose | null>(); // the same shape is worked out once
    const waiting = [...sources];
    for (let source = waiting.shift(); source; source = waiting.shift()) {
      const key = `${source.hash} ${source.piece}`;
      const mesh = await read.mesh(source);
      // Lettering that was kept together is not stood on its edge to make it fit.
      const whole =
        settings.split && source.piece === null && isLabel(mesh) && (await read.pieces(source.hash)).length > 1;
      const pose = poses.has(key) ? (poses.get(key) ?? null) : bestPose(mesh, settings.layFlat, whole ? flat : fits);
      poses.set(key, pose);
      const apart = pose || source.piece !== null || !settings.split ? 1 : (await read.pieces(source.hash)).length;
      if (pose) {
        ready.push({ item: source, pose });
      } else if (apart > 1) {
        waiting.unshift(...piecesOf({ name: source.part, hash: source.hash }, apart)); // a label that is too wide
      } else {
        tooBig.push({ ...source, size: extentOf(mesh) });
      }
      await breathe(); // the editor's other extensions share this thread
    }
    const { plates, left } = packPlates(ready, bed);
    for (const source of left) {
      tooBig.push({ ...source, size: extentOf(await read.mesh(source)) });
    }
    return { jobs: plates.map(asJob), tooBig };
  }

  function asJob(plate: Plate<Source>): StoredJob {
    return {
      id: randomUUID(),
      nudge: plate.nudge,
      sentAt: null,
      pieces: plate.spots.map(({ item, pose, at }) => ({
        ...item,
        size: sizeOf(pose.size),
        turn: pose.turn,
        at,
        outline: pose.outline.map(([x, y]) => [round(x + at[0]), round(y + at[1])]),
      })),
    };
  }

  /** The pieces a part is printed as. */
  async function sourcesOf(
    read: ReturnType<typeof reader>,
    part: { name: string; hash: string },
    split: boolean,
  ): Promise<Source[]> {
    const whole = !split || isLabel(await read.whole(part.hash));
    return piecesOf(part, whole ? 1 : (await read.pieces(part.hash)).length);
  }

  /** Works out the jobs that were not sent yet for other settings. What was sent stays as it was. */
  async function again(stored: Stored, settings: PrintSettings, bed: Bed): Promise<Stored> {
    const done = stored.jobs.filter((job) => job.sentAt);
    const waiting: Source[] = [
      ...stored.jobs.filter((job) => !job.sentAt).flatMap((job) => job.pieces),
      ...stored.tooBig,
    ];
    const begun = new Set(done.flatMap((job) => job.pieces.map((piece) => piece.part)));
    const read = reader(stored.model);
    const sources: Source[] = [];
    for (const part of stored.parts) {
      const own = waiting.filter((source) => source.part === part.name);
      if (own.length && !begun.has(part.name)) {
        sources.push(...(await sourcesOf(read, part, settings.split)));
      } else {
        sources.push(...own.map(({ part: of, hash, piece, name }) => ({ part: of, hash, piece, name })));
      }
    }
    const planned = await plan(stored.model, sources, settings, bed);
    return { ...stored, settings, jobs: [...done, ...planned.jobs], tooBig: planned.tooBig };
  }

  /** Draws the pieces that have no picture yet. True when there was one. */
  async function drawn(stored: Stored): Promise<boolean> {
    const read = reader(stored.model);
    const known = new Map<string, Point[][]>(); // the same shape lying the same way is drawn once
    let changed = false;
    for (const piece of stored.jobs.flatMap((job) => job.pieces)) {
      if (piece.shape) {
        continue;
      }
      const key = `${piece.hash} ${piece.piece} ${piece.turn.join(' ')}`;
      let loops = known.get(key);
      if (!loops) {
        try {
          loops = shadow(await read.mesh(piece), piece.turn);
        } catch (err) {
          log(`no picture of ${piece.name}: ${(err as Error).message}`);
          loops = [];
        }
        known.set(key, loops);
        await breathe();
      }
      piece.shape = loops.map((loop) => loop.map(([x, y]): Point => [round(x + piece.at[0]), round(y + piece.at[1])]));
      changed = true;
    }
    return changed;
  }

  const view = (stored: Stored): PrintList => ({
    parts: stored.parts,
    jobs: stored.jobs.map((job) => ({
      id: job.id,
      nudge: job.nudge,
      sentAt: job.sentAt,
      height: Math.max(...job.pieces.map((piece) => piece.size.height)),
      pieces: job.pieces.map(({ part, name, size, outline, shape }) => ({
        part,
        name,
        size,
        outline,
        shape: shape?.length ? shape : [outline],
      })),
    })),
    tooBig: stored.tooBig.map(({ name, size }) => ({ name, size })),
  });

  /** Lists nobody came back to make room for new ones. */
  async function prune(): Promise<void> {
    const names = await readdir(root).catch(() => []);
    const dated = await Promise.all(
      names.map(async (name) => ({
        name,
        time: await stat(path.join(root, name, 'list.json')).then(
          (info) => info.mtimeMs,
          () => 0,
        ),
      })),
    );
    dated.sort((a, b) => b.time - a.time);
    for (const { name } of dated.slice(MAX_LISTS)) {
      await rm(path.join(root, name), { recursive: true, force: true });
    }
  }

  return {
    get: (model, settings) =>
      queue(async () => {
        let stored = await load(model);
        const bed = bedOf(settings);
        const open = stored && (stored.tooBig.length > 0 || stored.jobs.some((job) => !job.sentAt));
        if (stored && open && bed && !sameSettings(stored.settings, settings)) {
          stored = await again(stored, settings, bed);
          await drawn(stored);
          await save(stored);
        } else if (stored && (await drawn(stored))) {
          await save(stored);
        }
        return stored && view(stored);
      }),
    make: (model, parts, settings) =>
      queue(async () => {
        const bed = bedOf(settings);
        if (!bed) {
          throw new Error('No printer has been chosen.');
        }
        await rm(folder(model), { recursive: true, force: true });
        await mkdir(folder(model), { recursive: true });
        for (const [hash, mesh] of new Map(parts.map((part) => [part.hash, part.mesh]))) {
          await copyFile(mesh, meshFile(model, hash));
        }
        const read = reader(model);
        const sources: Source[] = [];
        for (const part of parts) {
          sources.push(...(await sourcesOf(read, part, settings.split)));
        }
        const planned = await plan(model, sources, settings, bed);
        const stored: Stored = {
          version: VERSION,
          model,
          settings,
          parts: parts.map(({ name, hash }) => ({ name, hash })),
          ...planned,
        };
        await drawn(stored);
        await save(stored);
        await prune();
        return view(stored);
      }),
    file: (model, id) =>
      queue(async () => {
        const stored = await load(model);
        const index = stored?.jobs.findIndex((job) => job.id === id) ?? -1;
        if (!stored || index < 0) {
          return null;
        }
        const read = reader(model);
        const meshes = await Promise.all(
          stored.jobs[index].pieces.map(async (piece) => ({
            name: piece.name,
            positions: await read.mesh(piece),
            turn: piece.turn,
            at: piece.at,
          })),
        );
        return { data: write3mf(meshes), number: index + 1 };
      }),
    sent: (model, id) =>
      queue(async () => {
        const stored = await load(model);
        const job = stored?.jobs.find((candidate) => candidate.id === id);
        if (stored && job) {
          job.sentAt = new Date().toISOString();
          await save(stored);
        }
      }),
    clear: (model) => queue(() => rm(folder(model), { recursive: true, force: true })),
  };
}
