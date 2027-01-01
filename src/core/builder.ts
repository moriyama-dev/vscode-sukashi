// Turns one .scad file into one binary STL per named part.
//
// A model marks its parts with a small helper module:
//
//   module part(name, col) {
//     echo(str("@part|", name, "|", is_undef(col) ? "" : col));
//     if (is_undef($only) || $only == name) {
//       if (is_undef(col)) children(); else color(col) children();
//     }
//   }
//
// The builder first asks for the list of names (one cheap run that renders
// nothing), then renders every part on its own with -D $only="<name>".
// Rendering parts separately keeps each one a closed solid, so hiding a part
// in the viewer never leaves a hole in its neighbours.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Note } from '../shared/protocol';
import { backendArgs, type Engine, type EngineResult, engineText, runEngine } from './engine';

const PART_LINE = /^ECHO: "@part\|([^|]*)\|(.*)"$/;
const MESSAGE_LINE = /^(ECHO|WARNING|DEPRECATED|ERROR|TRACE|UI-WARNING|FONT-WARNING)\b/;
const NO_NAME = '@none';

/** Paste this at the top of a model to name its parts. */
export const PART_MODULE = `module part(name, col) {
  echo(str("@part|", name, "|", is_undef(col) ? "" : col));
  if (is_undef($only) || $only == name) {
    if (is_undef(col)) children(); else color(col) children();
  }
}
`;

export interface NamedPart {
  name: string;
  color: string;
}

export interface BuiltPart extends NamedPart {
  hash: string;
  triangles: number;
}

export type BuildResult =
  | { ok: true; parts: BuiltPart[]; messages: string[]; notes: Note[]; stray: boolean; ms: number }
  | { ok: false; error: string; messages: string[]; ms: number };

export function parseEngineOutput(text: string): { parts: NamedPart[]; messages: string[] } {
  const parts: NamedPart[] = [];
  const seen = new Set<string>();
  const messages: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const part = PART_LINE.exec(line);
    if (part) {
      if (!seen.has(part[1])) {
        seen.add(part[1]);
        parts.push({ name: part[1], color: part[2] });
      }
    } else if (MESSAGE_LINE.test(line)) {
      messages.push(line);
    }
  }
  return { parts, messages };
}

export function scadString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Returns the triangle count, or -1 when the buffer is not a binary STL. */
export function stlTriangleCount(buffer: Buffer): number {
  if (buffer.length < 84) {
    return -1;
  }
  const count = buffer.readUInt32LE(80);
  return buffer.length === 84 + count * 50 ? count : -1;
}

function errorText(result: EngineResult, file: string): string {
  const dir = path.dirname(file) + path.sep;
  // On Windows the engine names the folder with forward slashes.
  const dirWithSlashes = dir.split(path.sep).join('/');
  const lines = (result.stderr + '\n' + result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    // What the built-in engine says on every run about files it does not have; not about the model.
    .filter((line) => line && !/^(?:Could not initialize localization|Fontconfig error:)/.test(line))
    .filter((line) => !PART_LINE.test(line))
    .map((line) => line.split(dir).join('').split(dirWithSlashes).join(''));
  const important = lines.filter((line) => /error|can't|cannot|warning/i.test(line));
  return (
    (important.length ? important : lines.slice(-8)).join('\n') || `OpenSCAD exited with code ${String(result.code)}`
  );
}

async function pool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

type Rendered = { data: Buffer; triangles: number } | { empty: true; flat?: boolean } | { error: string };

async function renderStl(
  engine: Engine,
  file: string,
  workDir: string,
  index: number,
  only: string | null,
  signal?: AbortSignal,
): Promise<Rendered> {
  const out = path.join(workDir, `p${index}.stl`);
  const args = [...backendArgs(engine)];
  if (only !== null) {
    args.push('-D', `$only=${scadString(only)}`);
  }
  args.push('--export-format', 'binstl', '-o', out, file);
  const result = await runEngine(engine, args, { cwd: path.dirname(file), signal });
  if (result.code !== 0) {
    const text = result.stderr + result.stdout;
    if (/top level object is empty/i.test(text)) {
      return { empty: true };
    }
    if (/not a 3D object/i.test(text)) {
      return { empty: true, flat: true };
    }
    return { error: errorText(result, file) };
  }
  const data = await readFile(out);
  const triangles = stlTriangleCount(data);
  if (triangles < 0) {
    return { error: 'OpenSCAD wrote a file that is not a binary STL.' };
  }
  if (triangles === 0) {
    return { empty: true };
  }
  return { data, triangles };
}

export async function buildModel(
  engine: Engine,
  file: string,
  meshDir: string,
  options: {
    signal?: AbortSignal;
    seq?: number | string;
    /** Called when the parts are known and each time one is finished. */
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<BuildResult> {
  const started = Date.now();
  const workDir = path.join(meshDir, `build-${options.seq ?? 0}`);
  await mkdir(workDir, { recursive: true });
  try {
    const listFile = path.join(workDir, 'list.echo');
    const listed = await runEngine(engine, ['-D', `$only=${scadString(NO_NAME)}`, '-o', listFile, file], {
      cwd: path.dirname(file),
      signal: options.signal,
    });
    // With an .echo output, OpenSCAD writes its messages (errors included)
    // into that file instead of stderr.
    const echoText = engineText(engine, await readFile(listFile, 'utf8').catch(() => ''));
    if (listed.code !== 0) {
      const failed = { ...listed, stderr: `${listed.stderr}\n${echoText}` };
      return { ok: false, error: errorText(failed, file), messages: [], ms: Date.now() - started };
    }
    const { parts: named, messages } = parseEngineOutput(echoText + '\n' + listed.stderr);

    // A model without part() is shown as one piece.
    const wanted: { name: string; color: string; only: string | null; stray?: boolean }[] = named.length
      ? named.map((part) => ({ ...part, only: part.name }))
      : [{ name: path.basename(file, path.extname(file)), color: '', only: null }];
    const total = wanted.length;
    let done = 0;
    options.onProgress?.(done, total);
    // Geometry outside part() ends up in every part. Find it so the viewer can say so.
    if (named.length) {
      wanted.push({ name: '', color: '', only: NO_NAME, stray: true });
    }

    const concurrency = Math.max(1, Math.min(os.availableParallelism() - 1, 6));
    const rendered = await pool(wanted, concurrency, async (part, index) => {
      const result = await renderStl(engine, file, workDir, index, part.only, options.signal);
      if (!part.stray) {
        done += 1;
        options.onProgress?.(done, total);
      }
      return result;
    });

    const parts: BuiltPart[] = [];
    const notes: Note[] = [];
    let stray = false;
    for (let i = 0; i < wanted.length; i++) {
      const want = wanted[i];
      const got = rendered[i];
      if (want.stray) {
        stray = !('empty' in got) && !('error' in got);
        continue;
      }
      if ('error' in got) {
        return { ok: false, error: `${want.name}: ${got.error}`, messages, ms: Date.now() - started };
      }
      if ('empty' in got) {
        notes.push({ part: want.name, kind: got.flat ? 'flat' : 'empty' });
        continue;
      }
      const hash = createHash('sha1').update(got.data).digest('hex');
      await rename(path.join(workDir, `p${i}.stl`), path.join(meshDir, `${hash}.stl`));
      parts.push({ name: want.name, color: want.color, hash, triangles: got.triangles });
    }
    if (!parts.length) {
      return {
        ok: false,
        error: 'Nothing to show: the model has no 3D shape.',
        messages,
        ms: Date.now() - started,
      };
    }
    return { ok: true, parts, messages, notes, stray, ms: Date.now() - started };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Renders the whole model into one file. The extension of `outFile` picks the format. */
export async function exportWhole(
  engine: Engine,
  file: string,
  outFile: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const result = await runEngine(engine, [...backendArgs(engine), '-o', outFile, file], {
    cwd: path.dirname(file),
    signal: options.signal,
  });
  if (result.code !== 0) {
    throw new Error(errorText(result, file));
  }
}
