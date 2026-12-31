// Gives every part of a model a short ID (P1, P2, ...) that stays the same
// while the model is edited: a name keeps its number for as long as the file
// exists, a new name gets the next unused number, and the number of a removed
// part is never handed to another part. The numbers are kept in one JSON file
// outside the model folder.
//
// Several editor windows can use the file at once. Before a new number is
// handed out, the file is read again, so two windows never give the same
// number to different parts.

import path from 'node:path';

import { bare, isRecord, type Log, readState, serial, stateWriter } from './state-file';

export function formatId(number: number): string {
  return `P${number}`;
}

interface Entry {
  next: number;
  ids: Record<string, number>;
}

export interface IdStore {
  /** Returns one ID per name, in the same order. */
  assign(modelFile: string, names: string[]): Promise<string[]>;
  flush(): Promise<void>;
  file: string;
}

export async function openIdStore(stateDir: string, log: Log = () => {}): Promise<IdStore> {
  const file = path.join(stateDir, 'part-ids.json');
  const files = bare<Entry>();
  const writer = stateWriter(file, log);
  const queue = serial();
  let saving: Promise<void> = Promise.resolve();

  // Takes over what is on disk. A number on disk wins over one in memory:
  // it may have been shown to somebody in another window already.
  async function reload(): Promise<void> {
    const loaded = await readState(file, log);
    if (!isRecord(loaded) || !isRecord(loaded.files)) {
      return;
    }
    for (const [model, entry] of Object.entries(loaded.files)) {
      if (!isRecord(entry) || !Number.isInteger(entry.next) || !isRecord(entry.ids)) {
        continue;
      }
      const mine = files[model] ?? (files[model] = { next: 1, ids: bare<number>() });
      mine.next = Math.max(mine.next, entry.next as number);
      for (const [name, number] of Object.entries(entry.ids)) {
        if (Number.isInteger(number)) {
          mine.ids[name] = number as number;
        }
      }
    }
  }

  await reload();

  function assign(modelFile: string, names: string[]): Promise<string[]> {
    return queue(async () => {
      const known = (): Entry | undefined => files[modelFile];
      if (names.some((name) => !Number.isInteger(known()?.ids[name]))) {
        await reload();
      }
      const entry = files[modelFile] ?? (files[modelFile] = { next: 1, ids: bare<number>() });
      let changed = false;
      const ids = names.map((name) => {
        if (!Number.isInteger(entry.ids[name])) {
          entry.ids[name] = entry.next;
          entry.next += 1;
          changed = true;
        }
        return formatId(entry.ids[name]);
      });
      if (changed) {
        saving = writer.save({ files });
      }
      return ids;
    });
  }

  return { assign, flush: () => queue(() => saving), file };
}
