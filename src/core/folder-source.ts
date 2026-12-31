// A file source for one folder on disk, without VS Code: it scans the folder
// for .scad files and watches it. The tests use it to run a session on its
// own. Inside the editor, VS Code's own file watcher does this job
// (src/host/workspace-source.ts).

import { type FSWatcher, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FileSource, ScadFile } from './session';
import type { Log } from './state-file';

const SKIP_DIRS = new Set(['node_modules']);
const MAX_DEPTH = 5;
const MAX_FILES = 500;
const POLL_MS = 700;

export async function scanScadFiles(root: string): Promise<ScadFile[]> {
  const found: ScadFile[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (found.length >= MAX_FILES) {
        return;
      }
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) {
          await walk(full, depth + 1);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.scad')) {
        const info = await stat(full).catch(() => null);
        if (info) {
          found.push({ path: full, label: path.relative(root, full), mtimeMs: info.mtimeMs });
        }
      }
    }
  }
  await walk(root, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** True for a path with a hidden or skipped folder in it, counted from `root`. */
export function isIgnored(root: string, file: string): boolean {
  return path
    .relative(root, file)
    .split(path.sep)
    .some((part) => part.startsWith('.') || SKIP_DIRS.has(part));
}

export class FolderSource implements FileSource {
  private watcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private known = new Map<string, number>();

  constructor(
    private readonly root: string,
    private readonly log: Log = () => {},
  ) {}

  async list(): Promise<ScadFile[]> {
    const files = await scanScadFiles(this.root);
    this.known = new Map(files.map((file) => [file.path, file.mtimeMs]));
    return files;
  }

  label(file: string): string {
    const rel = path.relative(this.root, file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  }

  start(onChange: (file: string) => void): void {
    const report = (file: string): void => {
      if (!isIgnored(this.root, file)) {
        onChange(file);
      }
    };
    const poll = (): void => {
      this.pollTimer = setInterval(() => {
        void scanScadFiles(this.root).then((seen) => {
          for (const file of seen) {
            if (this.known.get(file.path) !== file.mtimeMs) {
              this.known.set(file.path, file.mtimeMs);
              report(file.path);
            }
          }
        });
      }, POLL_MS);
    };
    try {
      this.watcher = watch(this.root, { recursive: true }, (_event, filename) => {
        if (filename) {
          report(path.join(this.root, filename));
        }
      });
      this.watcher.on('error', (err) => {
        this.log(`watch failed (${err.message}); polling instead`);
        this.watcher?.close();
        this.watcher = null;
        poll();
      });
    } catch (err) {
      this.log(`watch unavailable (${(err as Error).message}); polling instead`);
      poll();
    }
  }

  watchAround(): void {
    // The whole folder is watched already.
  }

  dispose(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
