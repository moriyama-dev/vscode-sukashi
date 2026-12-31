// Temporary: shows whether text() finds fonts with the bundled OpenSCAD on this system.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const engine = path.join(repo, 'engine', 'openscad.cjs');
const launcher = path.join(repo, 'launcher', 'windows.cjs');
const prefix = process.platform === 'win32' ? [launcher, engine] : [engine];
const work = mkdtempSync(path.join(os.tmpdir(), 'sukashi-probe-'));

function attempt(label, source) {
  const file = path.join(work, 'model.scad');
  const out = path.join(work, 'model.3mf');
  rmSync(out, { force: true });
  writeFileSync(file, source);
  const started = Date.now();
  const result = spawnSync(process.execPath, [...prefix, '--backend=manifold', '-o', out, file], {
    cwd: work,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 256 * 1024 * 1024,
  });
  console.log(`===== ${label}`);
  console.log(`  exit=${result.status} signal=${result.signal} ms=${Date.now() - started}`);
  for (const line of `${result.stderr ?? ''}\n${result.stdout ?? ''}`.split(/\r?\n/).filter(Boolean).slice(-14)) {
    console.log(`  | ${line.length > 400 ? `${line.slice(0, 150)} … ${line.slice(-200)}` : line}`);
  }
  console.log(`  output: ${existsSync(out) ? `${statSync(out).size} bytes` : 'not made'}`);
}

attempt('a cube', 'cube(10);\n');
attempt('text with the default font', 'linear_extrude(2) text("Sukashi", size = 10);\n');
attempt('text with a named font', 'linear_extrude(2) text("Sukashi", size = 10, font = "Arial");\n');
console.log(`===== platform=${process.platform} node=${process.version}`);
rmSync(work, { recursive: true, force: true });
