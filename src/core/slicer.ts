// Finds Bambu Studio on this computer and starts it with files.
// It is looked for where its own installers put it; a path in the settings wins over that.

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Stands in the arguments for the files to open. */
export const FILE = '{file}';

export interface Program {
  command: string;
  /** The arguments, with FILE where the files go. */
  args: string[];
}

export interface Surroundings {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists(file: string): Promise<boolean>;
}

const FLATPAK_ID = 'com.bambulab.BambuStudio';

function here(): Surroundings {
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    exists: (file) =>
      access(file).then(
        () => true,
        () => false,
      ),
  };
}

function programAt(file: string, platform: NodeJS.Platform): Program {
  // On macOS an application is a folder, and `open` is what starts it.
  return platform === 'darwin' && file.toLowerCase().replace(/\/+$/, '').endsWith('.app')
    ? { command: 'open', args: ['-a', file, FILE] }
    : { command: file, args: [FILE] };
}

async function onPath(names: string[], where: Surroundings): Promise<string | null> {
  const paths = where.platform === 'win32' ? path.win32 : path.posix;
  const folders = (where.env.PATH ?? where.env.Path ?? '').split(paths.delimiter).filter(Boolean);
  for (const folder of folders) {
    for (const name of names) {
      const file = paths.join(folder, name);
      if (await where.exists(file)) {
        return file;
      }
    }
  }
  return null;
}

async function firstThatExists(files: string[], where: Surroundings): Promise<string | null> {
  for (const file of files) {
    if (await where.exists(file)) {
      return file;
    }
  }
  return null;
}

/**
 * How to start Bambu Studio here, or null when it is not found.
 * `configured` is the path from the settings; when it is given, nothing else is tried.
 */
export async function findBambuStudio(configured: string, where: Surroundings = here()): Promise<Program | null> {
  const chosen = configured.trim();
  if (chosen) {
    return (await where.exists(chosen)) ? programAt(chosen, where.platform) : null;
  }
  const { platform, env, home } = where;
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']].filter(
      (root): root is string => !!root,
    );
    const found =
      (await firstThatExists(
        [...new Set(roots)].map((root) => path.win32.join(root, 'Bambu Studio', 'bambu-studio.exe')),
        where,
      )) ?? (await onPath(['bambu-studio.exe'], where));
    return found ? programAt(found, platform) : null;
  }
  if (platform === 'darwin') {
    const found =
      (await firstThatExists(
        ['/Applications/BambuStudio.app', path.posix.join(home, 'Applications', 'BambuStudio.app')],
        where,
      )) ?? (await onPath(['bambu-studio', 'BambuStudio'], where));
    return found ? programAt(found, platform) : null;
  }
  const direct = await onPath(['bambu-studio', 'BambuStudio'], where);
  if (direct) {
    return programAt(direct, platform);
  }
  // The Flatpak. It is started the way its own menu entry does it: a file the sandbox
  // cannot see is handed over through the portal, any other keeps its path.
  const flatpak = await onPath(['flatpak'], where);
  const installs = [
    '/var/lib/flatpak',
    path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share'), 'flatpak'),
  ];
  if (
    flatpak &&
    (await firstThatExists(
      installs.map((root) => path.posix.join(root, 'app', FLATPAK_ID)),
      where,
    ))
  ) {
    return { command: flatpak, args: ['run', '--file-forwarding', FLATPAK_ID, '@@', FILE, '@@'] };
  }
  return null;
}

/**
 * Starts the program with the files and lets it run on its own.
 * Fails when it cannot be started, or when it stops with an error within `settleMs`.
 */
export function startProgram(program: Program, files: string[], settleMs = 1500): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = program.args.flatMap((arg) => (arg === FILE ? files : [arg]));
    const child = spawn(program.command, args, { detached: true, stdio: 'ignore' });
    let timer: NodeJS.Timeout | undefined;
    const finish = (err?: Error): void => {
      clearTimeout(timer);
      child.removeAllListeners();
      child.on('error', () => {}); // it runs on its own from here
      child.unref();
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };
    child.once('error', (err) => finish(err));
    child.once('exit', (code, signal) => {
      const how = signal ?? `exit code ${String(code)}`;
      finish(code === 0 ? undefined : new Error(`${path.basename(program.command)} stopped at once (${how}).`));
    });
    child.once('spawn', () => {
      timer = setTimeout(() => finish(), settleMs);
    });
  });
}
