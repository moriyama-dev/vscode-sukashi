// Remembers the faces that somebody marked, so that "P9-1" keeps meaning the
// same spot while the model is edited.
//
// A mark belongs to a part's name (like the part's ID does) and is a point
// with the direction the face was looking in. Its number is counted per part
// and never handed out twice. Which face is under the point is worked out
// again after every build (see session.ts).

import path from 'node:path';

import type { Vec3 } from '../shared/protocol';
import { bare, isRecord, type Log, readState, serial, stateWriter } from './state-file';

export interface StoredMark {
  part: string;
  n: number;
  point: Vec3;
  normal: Vec3;
}

interface PartMarks {
  next: number;
  marks: Record<string, { point: Vec3; normal: Vec3 }>;
}

type ModelMarks = Record<string, PartMarks>;

export interface MarkStore {
  /** Reads the file again and returns the marks of one model. */
  list(modelFile: string): Promise<StoredMark[]>;
  add(modelFile: string, part: string, point: Vec3, normal: Vec3): Promise<number>;
  remove(modelFile: string, part: string, n: number): Promise<void>;
  flush(): Promise<void>;
  file: string;
}

function isVec3(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number');
}

export function openMarkStore(stateDir: string, log: Log = () => {}): MarkStore {
  const file = path.join(stateDir, 'marks.json');
  const writer = stateWriter(file, log);
  const queue = serial();
  let saving: Promise<void> = Promise.resolve();

  // The file is small and several windows may write it, so it is read before every use.
  async function load(): Promise<Record<string, ModelMarks>> {
    const files = bare<ModelMarks>();
    const loaded = await readState(file, log);
    if (!isRecord(loaded) || !isRecord(loaded.files)) {
      return files;
    }
    for (const [model, parts] of Object.entries(loaded.files)) {
      if (!isRecord(parts)) {
        continue;
      }
      const mine = (files[model] = bare<PartMarks>());
      for (const [name, entry] of Object.entries(parts)) {
        if (!isRecord(entry) || !Number.isInteger(entry.next) || !isRecord(entry.marks)) {
          continue;
        }
        const marks = bare<{ point: Vec3; normal: Vec3 }>();
        for (const [n, mark] of Object.entries(entry.marks)) {
          if (isRecord(mark) && isVec3(mark.point) && isVec3(mark.normal) && /^[1-9]\d*$/.test(n)) {
            marks[n] = { point: mark.point, normal: mark.normal };
          }
        }
        mine[name] = { next: entry.next as number, marks };
      }
    }
    return files;
  }

  function list(modelFile: string): Promise<StoredMark[]> {
    return queue(async () => {
      await saving;
      const model = (await load())[modelFile];
      const found: StoredMark[] = [];
      for (const [part, entry] of Object.entries(model ?? {})) {
        for (const [n, mark] of Object.entries(entry.marks)) {
          found.push({ part, n: Number(n), point: mark.point, normal: mark.normal });
        }
      }
      return found.sort((a, b) => a.n - b.n);
    });
  }

  function add(modelFile: string, part: string, point: Vec3, normal: Vec3): Promise<number> {
    return queue(async () => {
      await saving;
      const files = await load();
      const model = files[modelFile] ?? (files[modelFile] = bare<PartMarks>());
      const entry = model[part] ?? (model[part] = { next: 1, marks: bare() });
      const n = entry.next;
      entry.next += 1;
      entry.marks[String(n)] = { point, normal };
      saving = writer.save({ files });
      await saving;
      return n;
    });
  }

  function remove(modelFile: string, part: string, n: number): Promise<void> {
    return queue(async () => {
      await saving;
      const files = await load();
      const entry = files[modelFile]?.[part];
      if (!entry || !(String(n) in entry.marks)) {
        return;
      }
      // The number is not handed out again: `next` stays where it is.
      delete entry.marks[String(n)];
      saving = writer.save({ files });
      await saving;
    });
  }

  return { list, add, remove, flush: () => queue(() => saving), file };
}
