import * as esbuild from 'esbuild';
import { readdirSync, rmSync } from 'node:fs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');

// Everything that runs in Node: the extension itself and the tests.
const node = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  loader: { '.html': 'text' },
  logLevel: 'warning',
};

const testEntries = (dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `${dir}/${name}`);

if (tests) {
  // A test file that was renamed or removed must not run again from an old build.
  rmSync('out/test', { recursive: true, force: true });
}

const configs = tests
  ? [
      { ...node, entryPoints: testEntries('test/unit'), outdir: 'out/test/unit', sourcemap: true },
      { ...node, entryPoints: testEntries('test/integration'), outdir: 'out/test/integration', sourcemap: true },
      { ...node, entryPoints: ['test/e2e/harness.ts'], outfile: 'out/test/e2e/harness.js', sourcemap: true },
    ]
  : [
      {
        ...node,
        entryPoints: ['src/extension.ts'],
        outfile: 'dist/extension.js',
        minify: production,
        sourcemap: !production,
      },
      // The page inside the preview: the 3D view and its controls, with three.js bundled in.
      {
        bundle: true,
        platform: 'browser',
        format: 'iife',
        target: 'es2022',
        entryPoints: ['src/viewer/main.ts'],
        outfile: 'dist/viewer.js',
        minify: production,
        sourcemap: !production,
        legalComments: 'none',
        logLevel: 'warning',
      },
      {
        bundle: true,
        entryPoints: ['src/viewer/style.css'],
        outfile: 'dist/viewer.css',
        minify: production,
        logLevel: 'warning',
      },
    ];

if (watch) {
  for (const config of configs) {
    const context = await esbuild.context(config);
    await context.watch();
  }
} else {
  await Promise.all(configs.map((config) => esbuild.build(config)));
}
