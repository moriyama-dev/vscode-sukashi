// Run before and after packaging (see "package" in package.json).
//
//   node scripts/check-package.mjs          what must be in place before the .vsix is made
//   node scripts/check-package.mjs --vsix   what the newest .vsix in release/ really contains
//
// The extension ships a 14 MB engine that is not in the repository, and a
// whitelist decides what goes into the package. Both are easy to get wrong
// without noticing, so they are checked here instead of by eye.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// SHA-256 of engine/openscad.cjs as scripts/fetch-engine.mjs writes it. Change it together with the version there.
const ENGINE_SHA256 = '0ec28941f947f411696ee563293c74470d67aa862118623933e70e6de5fbb845';

/**
 * Every file the package must contain, and nothing else (apart from what vsce adds itself).
 * vsce stores the readme and the changelog under lower-case names.
 */
const EXPECTED = [
  'LICENSE.txt',
  'THIRD-PARTY-NOTICES.md',
  'changelog.md',
  'dist/extension.js',
  'dist/viewer.css',
  'dist/viewer.js',
  'engine/openscad.cjs',
  'images/icon.png',
  'l10n/bundle.l10n.ja.json',
  'launcher/run.cjs',
  'licenses/GPL-2.0.txt',
  'licenses/GPL-3.0.txt',
  'licenses/LGPL-2.1.txt',
  'licenses/LGPL-3.0.txt',
  'licenses/MPL-2.0.txt',
  'licenses/OpenSCAD-libraries.txt',
  'package.json',
  'package.nls.ja.json',
  'package.nls.json',
  'readme.md',
];

const problems = [];

function checkSources() {
  const engine = path.join(repo, 'engine', 'openscad.cjs');
  if (!existsSync(engine)) {
    problems.push('engine/openscad.cjs is missing. Run "npm run fetch-engine".');
  } else if (createHash('sha256').update(readFileSync(engine)).digest('hex') !== ENGINE_SHA256) {
    problems.push('engine/openscad.cjs is not the pinned OpenSCAD build. Run "npm run fetch-engine".');
  }
  for (const file of ['images/icon.png', 'licenses/GPL-2.0.txt', 'licenses/GPL-3.0.txt', 'THIRD-PARTY-NOTICES.md']) {
    if (!existsSync(path.join(repo, file))) {
      problems.push(`${file} is missing.`);
    }
  }
  const manifest = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
  const changelog = readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8');
  if (!new RegExp(`^## ${manifest.version.replace(/\./g, '\\.')}( |$)`, 'm').test(changelog)) {
    problems.push(`CHANGELOG.md has no section for version ${manifest.version}.`);
  }
}

/** The names of the files in a zip, read from its central directory. */
function zipEntries(file) {
  const zip = readFileSync(file);
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) {
    end -= 1;
  }
  if (end < 0) {
    throw new Error(`${file} is not a zip file`);
  }
  const names = [];
  let offset = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    const nameLength = zip.readUInt16LE(offset + 28);
    names.push({
      name: zip.toString('utf8', offset + 46, offset + 46 + nameLength),
      size: zip.readUInt32LE(offset + 24),
    });
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return names;
}

function checkVsix() {
  const dir = path.join(repo, 'release');
  const newest = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith('.vsix'))
    .map((name) => path.join(dir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!newest) {
    problems.push('No .vsix in release/.');
    return;
  }
  const entries = zipEntries(newest);
  const files = entries
    .map((entry) => entry.name)
    .filter((name) => name.startsWith('extension/'))
    .map((name) => name.slice('extension/'.length))
    .sort();
  for (const name of EXPECTED) {
    if (!files.includes(name)) {
      problems.push(`${name} is not in the package.`);
    }
  }
  for (const name of files) {
    if (!EXPECTED.includes(name)) {
      problems.push(`${name} is in the package but should not be.`);
    }
  }
  const engine = entries.find((entry) => entry.name === 'extension/engine/openscad.cjs');
  if (engine && engine.size !== statSync(path.join(repo, 'engine', 'openscad.cjs')).size) {
    problems.push('The engine in the package is not the one in engine/.');
  }
  const mb = (statSync(newest).size / 1024 / 1024).toFixed(1);
  console.log(`${path.relative(repo, newest)}: ${files.length} files, ${mb} MB`);
}

if (process.argv.includes('--vsix')) {
  checkVsix();
} else {
  checkSources();
  // vsce writes the package there and does not make the folder itself.
  mkdirSync(path.join(repo, 'release'), { recursive: true });
}
if (problems.length) {
  console.error(problems.map((line) => `  ✖ ${line}`).join('\n'));
  process.exit(1);
}
