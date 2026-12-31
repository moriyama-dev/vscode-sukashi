import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

// VS Code puts its IPC socket in the user data folder. Unix sockets are
// limited to about 103 characters, which the default folder inside a deep
// checkout (such as the macOS runner's) exceeds, so use a short temp folder.
const userDataDir = mkdtempSync(join(tmpdir(), 'vsct-'));
// The tests write models into the opened folder, so it is a fresh one each run.
const workspaceFolder = mkdtempSync(join(tmpdir(), 'sukashi-ws-'));
// Part IDs and marks made by the tests must not land in the real ones.
const stateDir = mkdtempSync(join(tmpdir(), 'sukashi-state-'));

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  version: '1.143.0',
  workspaceFolder,
  launchArgs: ['--disable-extensions', '--user-data-dir', userDataDir],
  env: { SUKASHI_STATE_DIR: stateDir },
  mocha: { ui: 'bdd', timeout: 60000 },
});
