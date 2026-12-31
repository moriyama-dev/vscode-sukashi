// Starts the OpenSCAD WebAssembly build that ships with the extension.
//
//   node run.cjs <path of openscad.cjs> <arguments for OpenSCAD...>
//
// That build is made for a Unix system as a web page would see it. Two things
// are missing when it runs on a real computer, and this launcher supplies them.
//
// 1. Fonts. The build looks for fonts in /fonts, /usr/share/fonts and
//    /usr/local/share/fonts, and it does not see the variables of the system.
//    The launcher tells it where this system and this user keep their fonts,
//    so that text() works on macOS and Windows too.
//
// 2. Windows paths. The build passes every path straight to Node's file
//    functions, and it takes a path for absolute only when it starts with "/".
//    C:\Users\me\box.scad looks relative to it, and it stops before it has read
//    its arguments. On Windows the launcher shows it paths that look like Unix
//    paths:
//
//      C:\Users\me\box.scad      <->  /C:/Users/me/box.scad
//      \\server\share\box.scad   <->  /UNC/server/share/box.scad
//      /tmp, /fonts, /user-fonts  ->  the folders of this computer
//
//    and turns them back at the door of each file function the engine calls.
//    Nothing else of Node is changed, and the changes live only in the process
//    that runs the engine. Paths in what OpenSCAD prints keep the Unix look;
//    src/core/engine.ts turns those back on the whole text, where no path can
//    be cut in two.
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

/**
 * /C:/Users/me -> C:\Users\me. Anything that is not such a path is returned as it is.
 * @param folders names that stand for a folder of this computer, such as { '/tmp': 'C:\\Temp' }
 */
function toReal(given, folders = {}) {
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
  const named = /^\/+([^/]+)(\/.*)?$/.exec(text);
  if (named && Object.hasOwn(folders, `/${named[1]}`)) {
    return win.join(folders[`/${named[1]}`], named[2] ?? '');
  }
  return given;
}

/** An argument that is an absolute Windows path is a file or a folder; everything else is left alone. */
function toVirtualArgument(argument) {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(argument) ? toVirtual(argument) : argument;
}

/** The names that stand for a folder on Windows. */
function windowsFolders(env, home, tempDir) {
  const local = env.LOCALAPPDATA || win.join(home, 'AppData', 'Local');
  return {
    '/tmp': tempDir,
    '/fonts': win.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'Fonts'),
    '/user-fonts': win.join(local, 'Microsoft', 'Windows', 'Fonts'),
  };
}

/**
 * Where fonts are kept, as OPENSCAD_FONT_PATH wants it: folders joined by ":".
 * Folders that do not exist are skipped by the engine.
 */
function fontPath(platform, home) {
  if (platform === 'win32') {
    // The real folders have a ":" in their path; these names stand for them (see windowsFolders).
    return '/fonts:/user-fonts';
  }
  const folders =
    platform === 'darwin'
      ? ['/System/Library/Fonts', '/Library/Fonts', `${home}/Library/Fonts`]
      : // The system's folders are found without help. The user's own are not: the engine has a home of its own.
        [`${home}/.local/share/fonts`, `${home}/.fonts`];
  return folders.filter((folder) => !folder.includes(':')).join(':');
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

function translatePaths() {
  const folders = windowsFolders(process.env, os.homedir(), os.tmpdir());
  const real = (given) => toReal(given, folders);
  for (const name of PATH_FIRST) {
    const original = fs[name];
    fs[name] = (target, ...rest) => original.call(fs, real(target), ...rest);
  }
  const { renameSync, symlinkSync, readlinkSync } = fs;
  fs.renameSync = (from, to) => renameSync.call(fs, real(from), real(to));
  fs.symlinkSync = (target, link, ...rest) => symlinkSync.call(fs, real(target), real(link), ...rest);
  fs.readlinkSync = (link, ...rest) => {
    const target = readlinkSync.call(fs, real(link), ...rest);
    return typeof target === 'string' && win.isAbsolute(target) ? toVirtual(target) : target;
  };

  const cwd = process.cwd.bind(process);
  const chdir = process.chdir.bind(process);
  process.cwd = () => toVirtual(cwd());
  process.chdir = (folder) => chdir(real(folder));
}

if (require.main === module) {
  const [engine, ...rest] = process.argv.slice(2);
  if (!engine) {
    process.stderr.write('Usage: node run.cjs <path of openscad.cjs> <arguments for OpenSCAD...>\n');
    process.exit(2);
  }
  const windows = process.platform === 'win32';
  const enginePath = require('node:path').resolve(engine);
  // The engine reads its own name and its arguments from here when it is loaded.
  if (windows) {
    translatePaths();
    process.argv = [process.argv[0], toVirtual(enginePath), ...rest.map(toVirtualArgument)];
  } else {
    process.argv = [process.argv[0], enginePath, ...rest];
  }
  // It starts a moment after it is loaded, and reads these variables when it starts.
  const openscad = require(enginePath);
  const fonts = fontPath(process.platform, os.homedir());
  if (fonts) {
    openscad.ENV.OPENSCAD_FONT_PATH = fonts;
  }
} else {
  module.exports = { toVirtual, toReal, toVirtualArgument, windowsFolders, fontPath };
}
