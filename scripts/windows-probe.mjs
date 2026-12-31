// Temporary: shows how the bundled OpenSCAD behaves on Windows. Removed once the cause is known.
// It only runs OpenSCAD on the example model with differently written paths and reports what happened.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const engine = path.join(repo, 'engine', 'openscad.cjs');
const launcher = path.join(repo, 'launcher', 'windows.cjs');
// A throwaway copy of the example, so that nothing is written into the repository.
const work = mkdtempSync(path.join(os.tmpdir(), 'sukashi-probe-'));
cpSync(path.join(repo, 'examples', 'enclosure.scad'), path.join(work, 'enclosure.scad'));
const fwd = (p) => p.replaceAll('\\', '/');
const nodrive = (p) => fwd(p).replace(/^[A-Za-z]:/, '');

function attempt(label, args, options = {}) {
  const cwd = options.cwd ?? work;
  const result = spawnSync(process.execPath, [launcher, options.engine ?? engine, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    // Node prints the source line of an uncaught error, and the engine is one line of 14 MB.
    maxBuffer: 256 * 1024 * 1024,
  });
  console.log(`===== ${label}`);
  console.log(`  args: ${JSON.stringify(args)}  cwd: ${cwd}`);
  console.log(`  exit=${result.status} signal=${result.signal} error=${result.error?.message ?? ''}`);
  for (const [name, text] of [
    ['stdout', result.stdout],
    ['stderr', result.stderr],
  ]) {
    const lines = (text ?? '').split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(-25)) {
      console.log(`  ${name}: ${line.length > 600 ? `${line.slice(0, 150)} … ${line.slice(-300)}` : line}`);
    }
  }
  if (options.expect) {
    const made = existsSync(options.expect) ? `${statSync(options.expect).size} bytes` : 'not made';
    console.log(`  output ${options.expect}: ${made}`);
  }
}

const base = ['--backend=manifold', '--export-format', 'binstl'];
const out = (name) => path.join(work, name);
attempt('version', ['--version']);
attempt('version from the repo root, relative engine path', ['--version'], {
  cwd: repo,
  engine: 'engine/openscad.cjs',
});
attempt('export, relative paths', [...base, '-o', 'rel.stl', 'enclosure.scad'], { expect: out('rel.stl') });
attempt('export, absolute native paths', [...base, '-o', out('abs.stl'), out('enclosure.scad')], {
  expect: out('abs.stl'),
});
attempt('export, absolute forward-slash paths', [...base, '-o', fwd(out('fwd.stl')), fwd(out('enclosure.scad'))], {
  expect: out('fwd.stl'),
});
attempt(
  'export, absolute paths without the drive',
  [...base, '-o', nodrive(out('nodrive.stl')), nodrive(out('enclosure.scad'))],
  { expect: out('nodrive.stl') },
);
attempt(
  'export, relative output from another folder on the same drive',
  [...base, '-o', 'far.stl', out('enclosure.scad')],
  {
    cwd: repo,
    expect: path.join(repo, 'far.stl'),
  },
);
console.log(`===== work=${work} repo=${repo} platform=${process.platform} node=${process.version}`);
rmSync(work, { recursive: true, force: true });
rmSync(path.join(repo, 'far.stl'), { force: true });
