// Locates the OpenSCAD engine and runs it as a child process.
// The default engine is the official WebAssembly build that ships with the
// extension. A native OpenSCAD can be used instead.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface Engine {
  cmd: string;
  prefix: string[];
  kind: 'wasm' | 'native';
  env: NodeJS.ProcessEnv;
  version: string;
  /** The Manifold backend (fast) exists from the 2024 development builds on. */
  manifold: boolean;
}

export interface EngineResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_OUTPUT = 512 * 1024;

export async function resolveEngine(options: { bundledPath: string; nativePath?: string | null }): Promise<Engine> {
  let engine: Engine;
  if (options.nativePath) {
    engine = { cmd: options.nativePath, prefix: [], kind: 'native', env: process.env, version: '', manifold: false };
  } else if (existsSync(options.bundledPath)) {
    engine = {
      // Inside VS Code this is the editor's own executable. The variable makes it behave as plain Node.
      cmd: process.execPath,
      prefix: [options.bundledPath],
      kind: 'wasm',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      version: '',
      manifold: false,
    };
  } else {
    throw new Error(`The OpenSCAD engine is missing (${options.bundledPath}). Run "npm run fetch-engine".`);
  }
  const result = await runEngine(engine, ['--version']);
  const match = /OpenSCAD version (\S+)/.exec(result.stderr + result.stdout);
  if (!match) {
    throw new Error(`Could not read the OpenSCAD version from "${options.nativePath ?? options.bundledPath}".`);
  }
  engine.version = match[1];
  engine.manifold = Number.parseInt(match[1], 10) >= 2024;
  return engine;
}

export function runEngine(
  engine: Engine,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<EngineResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(engine.cmd, [...engine.prefix, ...args], {
      cwd: options.cwd,
      signal: options.signal,
      env: engine.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) {
        stdout += chunk.toString();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) {
        stderr += chunk.toString();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export function backendArgs(engine: Engine): string[] {
  return engine.manifold ? ['--backend=manifold'] : [];
}
