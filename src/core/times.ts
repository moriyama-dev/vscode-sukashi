// Remembers how long each model took to build, so that the page can say how
// long the next build will take. Losing this file costs nothing but that.

import path from 'node:path';

import { bare, isRecord, type Log, readState, serial, stateWriter } from './state-file';

const MAX_MODELS = 300;

export interface TimeStore {
  /** How long the last build of this model took, in ms, or null when it is not known. */
  get(modelFile: string): Promise<number | null>;
  set(modelFile: string, ms: number): Promise<void>;
  flush(): Promise<void>;
}

export function openTimeStore(stateDir: string, log: Log = () => {}): TimeStore {
  const file = path.join(stateDir, 'times.json');
  const writer = stateWriter(file, log);
  const queue = serial();

  // Several windows may write it, so it is read before every use.
  async function load(): Promise<Record<string, number>> {
    const files = bare<number>();
    const loaded = await readState(file, log);
    if (isRecord(loaded) && isRecord(loaded.files)) {
      for (const [model, ms] of Object.entries(loaded.files)) {
        if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
          files[model] = ms;
        }
      }
    }
    return files;
  }

  return {
    get: (modelFile) => queue(async () => (await load())[modelFile] ?? null),
    set: (modelFile, ms) =>
      queue(async () => {
        const files = await load();
        delete files[modelFile]; // so that it becomes the newest entry
        files[modelFile] = Math.max(1, Math.round(ms));
        const names = Object.keys(files);
        for (const name of names.slice(0, Math.max(0, names.length - MAX_MODELS))) {
          delete files[name];
        }
        await writer.save({ files });
      }),
    flush: () => queue(() => Promise.resolve()),
  };
}
