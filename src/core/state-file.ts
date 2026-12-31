// Small JSON files kept outside the model folder (part IDs, marks).
// They live in one place per user, not per editor, so that every editor on the
// machine gives the same part the same ID.
// Writes go through a temporary file so that a crash never leaves half a file.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type Log = (line: string) => void;

export function defaultStateDir(): string {
  if (process.env.SUKASHI_STATE_DIR) {
    return process.env.SUKASHI_STATE_DIR;
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'sukashi');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'sukashi');
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'sukashi');
}

/** Returns the parsed file, or null when it does not exist or cannot be read. */
export async function readState(file: string, log: Log = () => {}): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`${path.basename(file)} is ignored (${(err as Error).message})`);
    }
    return null;
  }
}

/** Saves run one after another; a failed save is logged and the value stays in memory. */
export function stateWriter(file: string, log: Log = () => {}): { save(value: unknown): Promise<void> } {
  let saving: Promise<void> = Promise.resolve();
  function save(value: unknown): Promise<void> {
    const text = JSON.stringify(value, null, 1);
    saving = saving
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, text, { mode: 0o600 });
        await rename(tmp, file);
      })
      .catch((err: Error) => log(`${path.basename(file)} was not saved (${err.message})`));
    return saving;
  }
  return { save };
}

/** An object without a prototype: a key called "constructor" or "__proto__" is an ordinary key. */
export function bare<T>(source: Record<string, T> = {}): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runs the given steps one after another, whatever order they were asked for in. */
export function serial(): <T>(step: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(step: () => Promise<T>): Promise<T> => {
    const run = last.then(step, step);
    last = run.catch(() => undefined);
    return run;
  };
}
