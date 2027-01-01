// Where Bambu Studio is looked for on each system, and how it is started.
// The systems are stood in for, so every one of them is checked wherever the tests run.

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { FILE, findBambuStudio, startProgram, type Surroundings } from '../../src/core/slicer';
import { tempDir } from './helpers';

function computer(
  platform: NodeJS.Platform,
  files: string[],
  env: Record<string, string | undefined> = {},
  home = platform === 'win32' ? 'C:\\Users\\me' : '/home/me',
): Surroundings {
  return { platform, env, home, exists: (file) => Promise.resolve(files.includes(file)) };
}

test('on Linux, a bambu-studio on the PATH is used as it is', async () => {
  const where = computer(
    'linux',
    ['/opt/bin/bambu-studio', '/usr/bin/flatpak', '/var/lib/flatpak/app/com.bambulab.BambuStudio'],
    {
      PATH: '/usr/bin:/opt/bin',
    },
  );
  assert.deepEqual(await findBambuStudio('', where), { command: '/opt/bin/bambu-studio', args: [FILE] });
});

test('on Linux, the Flatpak is started the way its menu entry starts it', async () => {
  const run = {
    command: '/usr/bin/flatpak',
    args: ['run', '--file-forwarding', 'com.bambulab.BambuStudio', '@@', FILE, '@@'],
  };
  const system = computer('linux', ['/usr/bin/flatpak', '/var/lib/flatpak/app/com.bambulab.BambuStudio'], {
    PATH: '/usr/local/bin:/usr/bin',
  });
  assert.deepEqual(await findBambuStudio('', system), run);
  const own = computer('linux', ['/usr/bin/flatpak', '/home/me/.local/share/flatpak/app/com.bambulab.BambuStudio'], {
    PATH: '/usr/bin',
  });
  assert.deepEqual(await findBambuStudio('', own), run);
  const moved = computer('linux', ['/usr/bin/flatpak', '/data/flatpak/app/com.bambulab.BambuStudio'], {
    PATH: '/usr/bin',
    XDG_DATA_HOME: '/data',
  });
  assert.deepEqual(await findBambuStudio('', moved), run);
  // Flatpak itself is there, Bambu Studio is not.
  assert.equal(await findBambuStudio('', computer('linux', ['/usr/bin/flatpak'], { PATH: '/usr/bin' })), null);
  assert.equal(await findBambuStudio('', computer('linux', [], {})), null);
});

test('on macOS, the application is opened with open', async () => {
  assert.deepEqual(await findBambuStudio('', computer('darwin', ['/Applications/BambuStudio.app'], {}, '/Users/me')), {
    command: 'open',
    args: ['-a', '/Applications/BambuStudio.app', FILE],
  });
  assert.deepEqual(
    await findBambuStudio('', computer('darwin', ['/Users/me/Applications/BambuStudio.app'], {}, '/Users/me')),
    { command: 'open', args: ['-a', '/Users/me/Applications/BambuStudio.app', FILE] },
  );
  assert.equal(await findBambuStudio('', computer('darwin', [], { PATH: '/usr/bin' }, '/Users/me')), null);
});

test('on Windows, the program is looked for under Program Files', async () => {
  const program = 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe';
  const where = computer('win32', [program], {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    Path: 'C:\\Windows',
  });
  assert.deepEqual(await findBambuStudio('', where), { command: program, args: [FILE] });
  const elsewhere = computer('win32', ['D:\\Tools\\bambu-studio.exe'], {
    ProgramFiles: 'C:\\Program Files',
    Path: 'C:\\Windows;D:\\Tools',
  });
  assert.deepEqual(await findBambuStudio('', elsewhere), { command: 'D:\\Tools\\bambu-studio.exe', args: [FILE] });
  assert.equal(await findBambuStudio('', computer('win32', [], { ProgramFiles: 'C:\\Program Files' })), null);
});

test('a path from the settings is the only place that is tried', async () => {
  const where = computer('linux', ['/opt/bin/bambu-studio', '/home/me/apps/BambuStudio.AppImage'], {
    PATH: '/opt/bin',
  });
  assert.deepEqual(await findBambuStudio('  /home/me/apps/BambuStudio.AppImage ', where), {
    command: '/home/me/apps/BambuStudio.AppImage',
    args: [FILE],
  });
  assert.equal(await findBambuStudio('/nowhere/bambu-studio', where), null, 'a wrong path is not silently replaced');
  const mac = computer('darwin', ['/Volumes/Apps/BambuStudio.app'], {}, '/Users/me');
  assert.deepEqual(await findBambuStudio('/Volumes/Apps/BambuStudio.app', mac), {
    command: 'open',
    args: ['-a', '/Volumes/Apps/BambuStudio.app', FILE],
  });
});

// ---- starting it ----

let dir = '';
let remove: () => Promise<void> = () => Promise.resolve();
before(async () => {
  ({ dir, remove } = await tempDir('slicer'));
});
after(() => remove());

/** A program that notes what it was started with, then behaves as told. */
async function standIn(name: string, then: string): Promise<{ script: string; note: string }> {
  const script = path.join(dir, `${name}.cjs`);
  const note = path.join(dir, `${name}.json`);
  await writeFile(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(note)}, JSON.stringify(process.argv.slice(2)));\n${then}\n`,
  );
  return { script, note };
}

test('the program is started with the files and left running', async () => {
  const { script, note } = await standIn('stays', 'setTimeout(() => {}, 3000);');
  const started = Date.now();
  const files = ['/models/box/my lid.stl', '/models/box/脚.stl'];
  await startProgram({ command: process.execPath, args: [script, '--open', FILE, 'last'] }, files, 400);
  assert.ok(Date.now() - started < 2500, 'it does not wait for the program to end');
  assert.deepEqual(JSON.parse(await readFile(note, 'utf8')), ['--open', ...files, 'last']);
});

test('a program that hands the file on and ends is fine too', async () => {
  const { script, note } = await standIn('hands-on', '');
  await startProgram({ command: process.execPath, args: [script, FILE] }, ['a.stl'], 5000);
  assert.deepEqual(JSON.parse(await readFile(note, 'utf8')), ['a.stl']);
});

test('a program that is missing, or stops with an error at once, is reported', async () => {
  await assert.rejects(startProgram({ command: path.join(dir, 'not-there'), args: [FILE] }, ['a.stl'], 400), /ENOENT/);
  const { script } = await standIn('fails', 'process.exit(3);');
  await assert.rejects(
    startProgram({ command: process.execPath, args: [script, FILE] }, ['a.stl'], 5000),
    /stopped at once \(exit code 3\)/,
  );
});
