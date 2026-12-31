// The built-in engine is made for Unix. On Windows a launcher shows it paths
// that look like Unix paths. These checks run on every system: the launcher
// uses Node's Windows path functions by name.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import { windowsPathsIn } from '../../src/core/engine';
import { REPO } from './helpers';

interface Launcher {
  toVirtual(real: string): string;
  toReal(given: unknown, tempDir?: string): unknown;
  toVirtualArgument(argument: string): string;
}
const launcher = createRequire(path.join(REPO, 'package.json'))('./launcher/windows.cjs') as Launcher;

test('a Windows path is shown to the engine as a path that starts with a slash', () => {
  assert.equal(launcher.toVirtual('C:\\Users\\me\\box.scad'), '/C:/Users/me/box.scad');
  assert.equal(launcher.toVirtual('d:/models/case/'), '/d:/models/case');
  assert.equal(launcher.toVirtual('C:\\'), '/C:/');
  assert.equal(launcher.toVirtual('\\\\nas\\share\\models\\box.scad'), '/UNC/nas/share/models/box.scad');
});

test('what the engine asks for is turned back into the Windows path', () => {
  assert.equal(launcher.toReal('/C:/Users/me/box.scad'), 'C:\\Users\\me\\box.scad');
  assert.equal(launcher.toReal('/C:'), 'C:\\');
  assert.equal(launcher.toReal('/C:/Users/me/../lib/part.scad'), 'C:\\Users\\lib\\part.scad');
  assert.equal(launcher.toReal('/UNC/nas/share/models/box.scad'), '\\\\nas\\share\\models\\box.scad');
  // The engine joins some paths with Node's Windows functions.
  assert.equal(launcher.toReal('\\C:\\Users\\me\\box.scad'), 'C:\\Users\\me\\box.scad');
  assert.equal(launcher.toReal('/tmp/openscad-1/a.txt', 'C:\\Temp'), 'C:\\Temp\\openscad-1\\a.txt');
});

test('every path comes back as it went in', () => {
  for (const real of ['C:\\Users\\me\\box.scad', 'D:\\', 'E:\\a b\\日本語\\箱.scad', '\\\\nas\\share\\x\\y.scad']) {
    assert.equal(launcher.toReal(launcher.toVirtual(real)), real);
  }
});

test('names without a drive, open files and other values are left alone', () => {
  assert.equal(launcher.toReal('box.scad'), 'box.scad');
  assert.equal(launcher.toReal('../lib/part.scad'), '../lib/part.scad');
  assert.equal(launcher.toReal('/etc/fonts/fonts.conf'), '/etc/fonts/fonts.conf');
  assert.equal(launcher.toReal(3), 3);
});

test('of the arguments, only absolute Windows paths are changed', () => {
  assert.equal(launcher.toVirtualArgument('C:\\Users\\me\\box.scad'), '/C:/Users/me/box.scad');
  assert.equal(launcher.toVirtualArgument('C:/Users/me/out.stl'), '/C:/Users/me/out.stl');
  assert.equal(launcher.toVirtualArgument('\\\\nas\\share\\box.scad'), '/UNC/nas/share/box.scad');
  for (const other of ['box.scad', '-o', '--backend=manifold', '$only="lid"', 'x="C:\\\\a"', 'binstl']) {
    assert.equal(launcher.toVirtualArgument(other), other);
  }
});

test('paths in what the engine prints are turned back', () => {
  assert.equal(
    windowsPathsIn('ERROR: Parser error: syntax error in file /C:/Users/me/box.scad, line 3'),
    'ERROR: Parser error: syntax error in file C:/Users/me/box.scad, line 3',
  );
  assert.equal(
    windowsPathsIn('WARNING: Can\'t open include file "/D:/lib/part.scad".\n/C:/a.scad'),
    'WARNING: Can\'t open include file "D:/lib/part.scad".\nC:/a.scad',
  );
  assert.equal(windowsPathsIn('in file /UNC/nas/share/box.scad, line 1'), 'in file //nas/share/box.scad, line 1');
  // Not paths of this kind: a ratio, a URL, a longer name.
  for (const text of ['ECHO: "1/C:/2"', 'see https://example.org/C:/x', 'ECHO: "@part|lid|SteelBlue"', 'a/UNC/b/c']) {
    assert.equal(windowsPathsIn(text), text);
  }
});
