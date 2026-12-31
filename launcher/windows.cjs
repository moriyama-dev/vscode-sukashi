// Starts the OpenSCAD WebAssembly build on Windows.
//
//   node windows.cjs <path of openscad.cjs> <arguments for OpenSCAD...>
//
// That build is made for Unix. It passes every path straight to Node's file
// functions, and it takes a path for absolute only when it starts with "/".
// A Windows path such as C:\Users\me\box.scad looks relative to it, and it
// stops before it has read its arguments.
//
// So this launcher shows it paths that look like Unix paths:
//
//   C:\Users\me\box.scad      <->  /C:/Users/me/box.scad
//   \\server\share\box.scad   <->  /UNC/server/share/box.scad
//   /tmp/...                   ->  the temp folder of this computer
//
// and turns them back into Windows paths at the door of each file function
// the engine calls. Nothing else of Node is changed, and the changes live
// only in the process that runs the engine.
//
// Paths in what OpenSCAD prints keep the Unix look; src/core/engine.ts turns
// those back, on the whole text, where no path can be cut in two.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const win = require('node:path').win32;

/** C:\Users\me -> /C:/Users/me. The path must be absolute. */
function toVirtual(real) {
  const full = win.resolve(real);
  const unc = /^\\\\([^\\]+)\\([^\\]+)(.*)$/.exec(full);
  if (unc) {
    return `/UNC/${unc[1]}/${unc[2]}${unc[3].replace(/\\/g, '/')}`;
  }
  return `/${full.replace(/\\/g, '/')}`;
}

/** /C:/Users/me -> C:\Users\me. Anything that is not such a path is returned as it is. */
function toReal(given, tempDir = os.tmpdir()) {
  if (typeof given !== 'string') {
    return given;
  }
  // The engine joins some paths with Node's Windows functions, which gives "\C:\Users\me".
  const text = given.replace(/\\/g, '/');
  const drive = /^\/+([A-Za-z]:)(\/.*)?$/.exec(text);
  if (drive) {
    return win.normalize(`${drive[1]}${drive[2] ?? '/'}`);
  }
  const unc = /^\/+UNC\/+([^/]+)\/+([^/]+)(\/.*)?$/.exec(text);
  if (unc) {
    return win.normalize(`\\\\${unc[1]}\\${unc[2]}${unc[3] ?? '/'}`);
  }
  const temp = /^\/+tmp(\/.*)?$/.exec(text);
  if (temp) {
    return win.join(tempDir, temp[1] ?? '');
  }
  return given;
}

/** An argument that is an absolute Windows path is a file or a folder; everything else is left alone. */
function toVirtualArgument(argument) {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(argument) ? toVirtual(argument) : argument;
}

/** The file functions the engine calls with a path first (the others take an open file). */
const PATH_FIRST = [
  'chmodSync',
  'chownSync',
  'lstatSync',
  'mkdirSync',
  'openSync',
  'readFileSync',
  'readdirSync',
  'rmdirSync',
  'statSync',
  'statfsSync',
  'truncateSync',
  'unlinkSync',
  'utimesSync',
  'writeFileSync',
];

function install() {
  for (const name of PATH_FIRST) {
    const original = fs[name];
    fs[name] = (target, ...rest) => original.call(fs, toReal(target), ...rest);
  }
  const { renameSync, symlinkSync, readlinkSync } = fs;
  fs.renameSync = (from, to) => renameSync.call(fs, toReal(from), toReal(to));
  fs.symlinkSync = (target, link, ...rest) => symlinkSync.call(fs, toReal(target), toReal(link), ...rest);
  fs.readlinkSync = (link, ...rest) => {
    const target = readlinkSync.call(fs, toReal(link), ...rest);
    return typeof target === 'string' && win.isAbsolute(target) ? toVirtual(target) : target;
  };

  const cwd = process.cwd.bind(process);
  const chdir = process.chdir.bind(process);
  process.cwd = () => toVirtual(cwd());
  process.chdir = (folder) => chdir(toReal(folder));
}

if (require.main === module) {
  const [engine, ...rest] = process.argv.slice(2);
  if (!engine) {
    process.stderr.write('Usage: node windows.cjs <path of openscad.cjs> <arguments for OpenSCAD...>\n');
    process.exit(2);
  }
  const enginePath = win.resolve(engine);
  install();
  // The engine reads its own name and its arguments from here when it is loaded.
  process.argv = [process.argv[0], toVirtual(enginePath), ...rest.map(toVirtualArgument)];
  require(enginePath);
} else {
  module.exports = { toVirtual, toReal, toVirtualArgument };
}
