// Shared by the unit tests: the real OpenSCAD engine and a place for temporary files.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildModel, type BuildResult } from '../../src/core/builder';
import { type Engine, resolveEngine } from '../../src/core/engine';
import { buildTopology, parseStl, type Topology } from '../../src/core/faces';

/** The tests run from the repository's folder (see package.json). */
export const REPO = process.cwd();

export const HELPER = `
module part(name, col) {
  echo(str("@part|", name, "|", is_undef(col) ? "" : col));
  if (is_undef($only) || $only == name) { if (is_undef(col)) children(); else color(col) children(); }
}
`;

let shared: Promise<Engine> | null = null;
export function engine(): Promise<Engine> {
  shared ??= resolveEngine({ bundledPath: path.join(REPO, 'engine', 'openscad.cjs') });
  return shared;
}

export async function tempDir(name: string): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `sukashi-${name}-`));
  // A store may still be saving in the background; Windows then refuses the first try.
  return { dir, remove: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

export async function build(dir: string, name: string, source: string): Promise<BuildResult> {
  const file = path.join(dir, name);
  await writeFile(file, source);
  return buildModel(await engine(), file, dir, { seq: name });
}

/** Builds a model that is one piece and returns its triangles with their neighbours worked out. */
export async function meshOf(dir: string, name: string, source: string): Promise<Topology> {
  const result = await build(dir, name, source);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return buildTopology(parseStl(await readFile(path.join(dir, `${result.parts[0].hash}.stl`))));
}

/** Waits until the check returns something, for at most ten seconds. */
export async function until<T>(check: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
