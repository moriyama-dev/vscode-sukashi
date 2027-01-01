// Runs inside a real VS Code (see .vscode-test.mjs): the extension is loaded
// the way a user gets it, and driven through its commands and settings.

import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import * as vscode from 'vscode';

import type { PrintList, Snapshot } from '../../src/shared/protocol';

/** What activate() returns (src/host/controller.ts). Declared here so the test bundle does not pull the extension in. */
interface Sukashi {
  currentSession(): { snapshot(): Snapshot; settled(): Promise<Snapshot> } | null;
  apiPort(): number | null;
  problems(): [vscode.Uri, readonly vscode.Diagnostic[]][];
  previewPanel(): vscode.WebviewPanel | null;
  pageReady(): Promise<boolean>;
  fromPage(message: unknown): Promise<void>;
  chooseSaveTarget: (suggested: vscode.Uri, filters: Record<string, string[]>) => Thenable<vscode.Uri | undefined>;
  writeClipboard: (text: string) => Thenable<void>;
  bambuStudio: {
    find(configured: string): Promise<Program | null>;
    start(program: Program, files: string[]): Promise<void>;
  };
  viewerOf(uri: vscode.Uri): {
    snapshot(): Snapshot | null;
    ready(): boolean | null;
    floating(): boolean;
    fromPage(message: unknown): Promise<void>;
  } | null;
  previewFloating(): boolean;
  printList(): Promise<PrintList | null>;
}

interface Program {
  command: string;
  args: string[];
}

const REPO = path.resolve(__dirname, '..', '..', '..');
const API_PORT = 47000 + (process.pid % 900);

async function until<T>(check: () => T | Promise<T>, what: string, ms = 30000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function request(
  method: string,
  route: string,
  body?: string,
  headers?: Record<string, string>,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: API_PORT, method, path: route, headers }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('Sukashi in VS Code', () => {
  let sukashi: Sukashi;
  let folder: string;
  const file = (name: string): string => path.join(folder, name);
  const state = (): Snapshot | null => sukashi.currentSession()?.snapshot() ?? null;
  /** Waits for the preview to show the given file, built. */
  const shown = (name: string, check: (now: Snapshot) => boolean = () => true): Promise<Snapshot> =>
    until(() => {
      const now = state();
      return now && now.file === name && now.status !== 'building' && now.status !== 'idle' && check(now) ? now : null;
    }, `${name} in the preview`);

  before(async () => {
    const root = vscode.workspace.workspaceFolders?.[0];
    assert.ok(root, 'the tests need an opened folder');
    folder = root.uri.fsPath;
    const extension = vscode.extensions.getExtension<Sukashi>('moriyama-dev.vscode-sukashi');
    assert.ok(extension, 'the extension is installed');
    sukashi = await extension.activate();
    await writeFile(file('enclosure.scad'), await readFile(path.join(REPO, 'examples', 'enclosure.scad')));
  });

  after(async () => {
    await vscode.workspace
      .getConfiguration('sukashi')
      .update('localApi.enabled', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('adds its commands and costs nothing until it is used', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const name of [
      'openPreview',
      'showOnlyThisFile',
      'followSavedFiles',
      'insertPartModule',
      'moveToNewWindow',
      'moveToMainWindow',
      'showLog',
    ]) {
      assert.ok(commands.includes(`sukashi.${name}`), `sukashi.${name} is registered`);
    }
    assert.equal(sukashi.currentSession(), null, 'no engine runs before the preview is opened');
    assert.equal(sukashi.previewPanel(), null);
    assert.equal(sukashi.apiPort(), null, 'the local API is off unless the user turns it on');
  });

  it('opens the preview beside the editor and builds the model with the built-in OpenSCAD', async () => {
    const document = await vscode.workspace.openTextDocument(file('enclosure.scad'));
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand('sukashi.openPreview');
    const now = await shown('enclosure.scad');
    assert.equal(now.status, 'ok', now.error ?? '');
    assert.equal(now.engine.kind, 'wasm');
    assert.deepEqual(
      now.model?.parts.map((part) => `${part.id} ${part.name}`),
      [
        'P1 case',
        'P2 lid',
        'P3 standoff1',
        'P4 standoff2',
        'P5 standoff3',
        'P6 standoff4',
        'P7 pcb',
        'P8 battery',
        'P9 button',
      ],
    );
    const panel = sukashi.previewPanel();
    assert.ok(panel);
    assert.equal(panel.viewType, 'sukashi.preview');
    await until(() => panel.title === 'Sukashi: enclosure.scad', 'the title of the preview');
    assert.notEqual(panel.viewColumn, vscode.window.activeTextEditor?.viewColumn, 'the preview is beside the editor');
    assert.equal(
      vscode.window.activeTextEditor?.document.uri.fsPath,
      file('enclosure.scad'),
      'the editor keeps the keyboard',
    );
    // The page inside the preview started: its script ran under the security policy and reached the extension.
    const webgl = await Promise.race([
      sukashi.pageReady(),
      new Promise<'no answer'>((resolve) => setTimeout(() => resolve('no answer'), 20000)),
    ]);
    assert.notEqual(webgl, 'no answer', 'the page inside the preview did not start');
    console.log(`      (the page started; WebGL ${webgl === true ? 'works' : 'is not available'} on this machine)`);

    // Running the command again does not open a second preview.
    await vscode.commands.executeCommand('sukashi.openPreview');
    const previews = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputWebview);
    assert.equal(previews.length, 1);
  });

  it('lists an error on its line in Problems, and takes it away when the file is fixed', async () => {
    await writeFile(file('broken.scad'), 'cube(5);\ncube([1, 2, 3);\n');
    const now = await shown('broken.scad', (snapshot) => snapshot.status === 'error');
    assert.match(now.error ?? '', /line 2/);
    const problems = await until(() => {
      const found = sukashi.problems();
      return found.length ? found : null;
    }, 'a problem');
    assert.equal(problems.length, 1);
    assert.equal(problems[0][0].fsPath, file('broken.scad'));
    assert.equal(problems[0][1].length, 1);
    assert.equal(problems[0][1][0].range.start.line, 1);
    assert.equal(problems[0][1][0].severity, vscode.DiagnosticSeverity.Error);
    assert.equal(problems[0][1][0].source, 'OpenSCAD');
    assert.match(problems[0][1][0].message, /syntax error/);
    // VS Code's own list has it too, which is what the Problems panel and other tools read.
    const listed = vscode.languages.getDiagnostics(vscode.Uri.file(file('broken.scad')));
    assert.equal(listed.length, 1);

    await writeFile(file('broken.scad'), 'cube(5);\necho(not_defined);\n');
    await shown('broken.scad', (snapshot) => snapshot.status === 'ok');
    const warnings = await until(() => {
      const found = sukashi.problems();
      return found.length === 1 && found[0][1][0].severity === vscode.DiagnosticSeverity.Warning ? found : null;
    }, 'the warning');
    assert.equal(warnings[0][1][0].range.start.line, 1);

    await writeFile(file('broken.scad'), 'cube(5);\n');
    await until(() => sukashi.problems().length === 0, 'the problems to go away');
  });

  it('follows the file that was saved last, holds one file on request, and lets go again', async () => {
    await writeFile(file('second.scad'), 'cube([20, 10, 5]);\n');
    await shown('second.scad');

    await vscode.commands.executeCommand('sukashi.showOnlyThisFile', vscode.Uri.file(file('enclosure.scad')));
    let now = await shown('enclosure.scad');
    assert.equal(now.pinned, true);
    await writeFile(file('second.scad'), 'cube([21, 10, 5]);\n');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(state()?.file, 'enclosure.scad', 'another save does not take over a held file');

    await vscode.commands.executeCommand('sukashi.followSavedFiles');
    await until(() => state()?.pinned === false, 'the file to be let go');
    await writeFile(file('second.scad'), 'cube([22, 10, 5]);\n');
    now = await shown('second.scad');
    assert.equal(now.follow, true);

    // The setting switches following off; the page's own switch writes the same setting.
    await sukashi.fromPage({ type: 'setFollow', follow: false });
    await until(() => state()?.follow === false, 'following to be off');
    assert.equal(vscode.workspace.getConfiguration('sukashi').get('followSavedFiles'), false);
    await writeFile(file('enclosure.scad'), await readFile(path.join(REPO, 'examples', 'enclosure.scad')));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(state()?.file, 'second.scad');
    await vscode.workspace
      .getConfiguration('sukashi')
      .update('followSavedFiles', undefined, vscode.ConfigurationTarget.Global);
    await until(() => state()?.follow === true, 'following to be on again');
  });

  it('lists the .scad files of the folder, newest first', async () => {
    const files = state()?.files.map((entry) => entry.label) ?? [];
    assert.deepEqual([...files].sort(), ['broken.scad', 'enclosure.scad', 'second.scad']);
    assert.equal(files[0], 'enclosure.scad');
    await sukashi.fromPage({ type: 'select', path: file('enclosure.scad') });
    await shown('enclosure.scad');
  });

  it('carries out what the page asks for: copying, marking a face, saving a part', async () => {
    // A stand-in takes the text: the real clipboard belongs to whoever is working on this computer.
    const copied: string[] = [];
    const writeClipboard = sukashi.writeClipboard;
    sukashi.writeClipboard = (text) => {
      copied.push(text);
      return Promise.resolve();
    };
    try {
      await sukashi.fromPage({ type: 'copy', text: 'P2 lid' });
    } finally {
      sukashi.writeClipboard = writeClipboard;
    }
    assert.deepEqual(copied, ['P2 lid']);

    const lid = state()?.model?.parts.find((part) => part.name === 'lid');
    assert.ok(lid);
    // The first triangle of the lid's mesh; whichever face it is on gets the mark.
    await sukashi.fromPage({ type: 'addMark', part: 'lid', hash: lid.hash, triangle: 0, point: [10, 10, 30] });
    const marks = state()?.marks ?? [];
    assert.equal(marks.length, 1);
    assert.equal(marks[0].id, 'P2-1');

    // A dialog cannot be pressed from a test: a stand-in accepts the name that the dialog would start with.
    const asked: string[] = [];
    const original = sukashi.chooseSaveTarget;
    sukashi.chooseSaveTarget = (suggested, filters) => {
      asked.push(`${path.basename(suggested.fsPath)} ${Object.keys(filters).join()}`);
      // The 3MF is saved under a name without its ending, as a person might type it.
      return Promise.resolve(suggested.fsPath.endsWith('.3mf') ? vscode.Uri.file(file('whole')) : suggested);
    };
    try {
      await sukashi.fromPage({ type: 'saveStl', hash: lid.hash, name: 'lid' });
      await sukashi.fromPage({ type: 'export3mf' });
    } finally {
      sukashi.chooseSaveTarget = original;
    }
    assert.deepEqual(asked, ['lid.stl STL', 'enclosure.3mf 3MF'], 'the dialog starts next to the model');
    const stl = await readFile(file('lid.stl'));
    assert.equal(stl.length, 84 + stl.readUInt32LE(80) * 50);
    assert.equal((await readFile(file('whole.3mf'))).subarray(0, 2).toString(), 'PK');
    await sukashi.fromPage({ type: 'removeMark', part: 'lid', n: 1 });
    assert.equal(state()?.marks.length, 0);
  });

  it('writes one file per part for Bambu Studio and starts it with those files', async () => {
    // A stand-in takes the place of Bambu Studio, so that nothing opens on the screen.
    const started: { program: string; files: string[] }[] = [];
    const settings: string[] = [];
    const original = sukashi.bambuStudio;
    let installed = true;
    sukashi.bambuStudio = {
      find: (configured) => {
        settings.push(configured);
        return Promise.resolve(installed ? { command: 'stand-in', args: ['--open', '{file}'] } : null);
      },
      start: (program, files) => {
        started.push({ program: `${program.command} ${program.args.join(' ')}`, files });
        return Promise.resolve();
      },
    };
    try {
      await sukashi.fromPage({ type: 'openInBambuStudio' });
      assert.deepEqual(settings, [''], 'no path is set, so Sukashi looks for Bambu Studio itself');
      assert.equal(started.length, 1);
      assert.equal(started[0].program, 'stand-in --open {file}');
      const folder = path.dirname(started[0].files[0]);
      assert.equal(path.basename(folder), 'enclosure');
      assert.notEqual(folder, path.dirname(file('enclosure.scad')), 'not among the models');
      const names = state()?.model?.parts.map((part) => `${part.name}.stl`) ?? [];
      assert.ok(names.length > 1);
      assert.deepEqual(
        started[0].files.map((target) => path.relative(folder, target)),
        names,
        'every part has a file of its own, named after the part',
      );
      for (const target of started[0].files) {
        const bytes = await readFile(target);
        assert.equal(bytes.length, 84 + bytes.readUInt32LE(80) * 50, 'a binary STL');
      }

      // Only the parts that are shown go, and what an earlier click left behind is cleared away.
      await sukashi.fromPage({ type: 'openInBambuStudio', only: ['lid', 'pcb'] });
      assert.equal(started.length, 2);
      assert.deepEqual(
        started[1].files.map((target) => path.relative(folder, target)),
        ['lid.stl', 'pcb.stl'],
      );
      assert.deepEqual((await readdir(folder)).sort(), ['lid.stl', 'pcb.stl']);

      // A print job is one 3MF file with everything in its place. The printer is the user's setting.
      const print = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('sukashi.print');
      const only = state()?.model?.parts.map((part) => part.name) ?? [];
      const chosen = { printer: 'a1', size: { width: 220, depth: 220, height: 250 }, layFlat: true, split: true };
      await sukashi.fromPage({ type: 'setPrint', settings: chosen, only });
      assert.equal(print().get('printer'), 'a1');
      const made = await sukashi.printList();
      assert.ok(made && made.jobs.length > 0);
      await sukashi.fromPage({ type: 'sendJob', job: made.jobs[0].id });
      assert.equal(started.length, 3);
      assert.deepEqual(started[2].files, [path.join(folder, 'enclosure-1.3mf')]);
      assert.equal((await readFile(started[2].files[0])).subarray(0, 2).toString(), 'PK');
      assert.ok((await sukashi.printList())?.jobs[0].sentAt);
      await sukashi.fromPage({ type: 'clearPrint' });
      assert.equal(await sukashi.printList(), null);
      await print().update('printer', undefined, vscode.ConfigurationTarget.Global);

      installed = false;
      await sukashi.fromPage({ type: 'openInBambuStudio' });
      assert.equal(started.length, 3, 'nothing is started when Bambu Studio is not found');
    } finally {
      sukashi.bambuStudio = original;
    }
  });

  it('inserts the part() module once', async () => {
    await writeFile(file('plain.scad'), 'cube(3);\n');
    const document = await vscode.workspace.openTextDocument(file('plain.scad'));
    await vscode.window.showTextDocument(document, vscode.ViewColumn.One);
    await vscode.commands.executeCommand('sukashi.insertPartModule');
    const text = document.getText();
    assert.match(text, /^\/\/ .*part\("lid", "SteelBlue"\).*\nmodule part\(name, col\) \{\n/);
    assert.ok(text.endsWith('}\n\ncube(3);\n'));
    await vscode.commands.executeCommand('sukashi.insertPartModule');
    assert.equal(document.getText(), text, 'a second time changes nothing');
    await document.save();
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  it('answers tools on this computer when the local API is switched on', async () => {
    const config = vscode.workspace.getConfiguration('sukashi');
    await config.update('localApi.port', API_PORT, vscode.ConfigurationTarget.Global);
    await config.update('localApi.enabled', true, vscode.ConfigurationTarget.Global);
    await until(() => sukashi.apiPort() === API_PORT, 'the local API to listen');

    const ping = JSON.parse((await request('GET', '/api/ping')).text) as { app: string; version: string };
    assert.equal(ping.app, 'sukashi');
    assert.match(ping.version, /^\d+\.\d+\.\d+$/);

    const opened = await request('POST', '/api/open', JSON.stringify({ path: file('enclosure.scad') }), {
      'X-Sukashi': '1',
    });
    assert.equal(opened.status, 200, opened.text);
    assert.deepEqual(JSON.parse(opened.text), {
      ok: true,
      file: 'enclosure.scad',
      path: file('enclosure.scad'),
      status: 'ok',
      error: null,
    });
    assert.equal(state()?.pinned, true);
    const parts = (await request('GET', '/api/parts')).text;
    assert.equal(parts.split('\n')[0], 'enclosure.scad');
    assert.ok(parts.includes('P2\tlid\n'));
    const snapshot = JSON.parse((await request('GET', '/api/state')).text) as Snapshot;
    assert.equal(snapshot.status, 'ok');
    assert.equal(snapshot.model?.parts.length, 9);
    assert.equal((await request('POST', '/api/open', JSON.stringify({ path: folder }))).status, 403);
    // A folder: let go of the held file.
    const followed = await request('POST', '/api/open', JSON.stringify({ path: folder }), { 'X-Sukashi': '1' });
    assert.equal(followed.status, 200);
    assert.equal(state()?.pinned, false);

    await config.update('localApi.enabled', false, vscode.ConfigurationTarget.Global);
    await until(() => sukashi.apiPort() === null, 'the local API to stop');
    await assert.rejects(request('GET', '/api/ping'), 'nothing listens any more');
    await config.update('localApi.port', undefined, vscode.ConfigurationTarget.Global);
  });

  /** The tab of the viewer of a file, with the group it is in. */
  const viewerTab = (uri: vscode.Uri): { tab: vscode.Tab; group: vscode.TabGroup } | null => {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input: unknown = tab.input;
        if (
          input instanceof vscode.TabInputCustom &&
          input.viewType === 'sukashi.viewer' &&
          input.uri.toString() === uri.toString()
        ) {
          return { tab, group };
        }
      }
    }
    return null;
  };
  const previewGroup = (): vscode.TabGroup | null =>
    vscode.window.tabGroups.all.find((group) =>
      group.tabs.some((tab) => {
        const input: unknown = tab.input;
        return input instanceof vscode.TabInputWebview && input.viewType.endsWith('sukashi.preview');
      }),
    ) ?? null;
  const groups = (): number => vscode.window.tabGroups.all.length;

  it('opens a .scad file in a viewer of its own, which stays on that file', async () => {
    const uri = vscode.Uri.file(file('second.scad'));
    await writeFile(file('second.scad'), 'cube([23, 10, 5]);\n');
    await shown('second.scad');
    await vscode.commands.executeCommand('vscode.openWith', uri, 'sukashi.viewer', vscode.ViewColumn.One);
    const viewer = await until(() => sukashi.viewerOf(uri), 'the viewer of second.scad');
    const built = (): Snapshot | null => {
      const now = viewer.snapshot();
      return now && now.status === 'ok' && now.model ? now : null;
    };
    let now = await until(built, 'the model in the viewer');
    assert.equal(now.file, 'second.scad');
    assert.equal(now.pinned, true);
    assert.equal(now.model?.parts.length, 1);
    await until(() => viewer.ready() !== null, 'the page of the viewer');
    assert.ok(viewerTab(uri), 'the file has a tab of the viewer');
    assert.ok(sukashi.previewPanel(), 'the preview is still there');

    // The page of a viewer cannot switch to another file, and a save elsewhere does not take it over.
    await viewer.fromPage({ type: 'select', path: file('enclosure.scad') });
    await viewer.fromPage({ type: 'unpin' });
    await writeFile(file('enclosure.scad'), await readFile(path.join(REPO, 'examples', 'enclosure.scad')));
    await shown('enclosure.scad');
    assert.equal(viewer.snapshot()?.file, 'second.scad');

    // Its own file is built again when it is saved, and the preview follows the same save.
    const version = now.version;
    await writeFile(file('second.scad'), 'cube([24, 10, 5]);\n');
    now = await until(() => {
      const next = built();
      return next && next.version > version && next.updatedAt !== now.updatedAt ? next : null;
    }, 'the viewer to build the new save');
    await shown('second.scad', (preview) => preview.status === 'ok');

    // Both pages show the same model: a mark put on one appears on the other.
    const part = state()?.model?.parts[0];
    assert.ok(part);
    await sukashi.fromPage({ type: 'addMark', part: part.name, hash: part.hash, triangle: 0, point: [1, 1, 5] });
    assert.equal(state()?.marks.length, 1);
    await until(() => viewer.snapshot()?.marks.length === 1, 'the mark to show in the viewer');
    await viewer.fromPage({ type: 'removeMark', part: part.name, n: 1 });
    await until(() => state()?.marks.length === 0, 'the mark to go from the preview');

    // An error in the model is listed once, although two pages found it.
    await writeFile(file('second.scad'), 'cube([1, 2, 3);\n');
    await until(
      () => viewer.snapshot()?.status === 'error' && state()?.status === 'error' && state()?.file === 'second.scad',
      'both pages to report the error',
    );
    const listed = sukashi.problems().filter(([where]) => where.fsPath === file('second.scad'));
    assert.equal(listed.length, 1);
    assert.equal(listed[0][1].length, 1, 'two pages on one model say a thing once');
    await writeFile(file('second.scad'), 'cube([24, 10, 5]);\n');
    await until(() => viewer.snapshot()?.status === 'ok' && state()?.status === 'ok', 'both pages to build again');
    assert.equal(sukashi.problems().filter(([where]) => where.fsPath === file('second.scad')).length, 0);
  });

  it('moves a viewer and the preview into a window of their own, and back', async () => {
    const uri = vscode.Uri.file(file('second.scad'));
    // Both share the first group with a text file, so that a group more means a window more.
    const document = await vscode.workspace.openTextDocument(file('enclosure.scad'));
    await vscode.window.showTextDocument(document, vscode.ViewColumn.One);
    const panel = sukashi.previewPanel();
    assert.ok(panel);
    panel.reveal(vscode.ViewColumn.One);
    await until(() => panel.viewColumn === vscode.ViewColumn.One && groups() === 1, 'everything to be in one group');

    // The viewer, with the commands. They act on the page in front, or else on the one used last.
    await vscode.commands.executeCommand('vscode.openWith', uri, 'sukashi.viewer', vscode.ViewColumn.One);
    await until(() => viewerTab(uri)?.tab.isActive, 'the viewer to be in front');
    await vscode.commands.executeCommand('sukashi.moveToNewWindow');
    // The tabs are reported a moment after the window: wait for both.
    await until(
      () => sukashi.viewerOf(uri)?.floating() && groups() === 2 && viewerTab(uri)?.group.tabs.length === 1,
      'the viewer to be alone in a window of its own',
    );
    assert.equal(sukashi.viewerOf(uri)?.snapshot()?.status, 'ok', 'the model is still there');
    await vscode.commands.executeCommand('sukashi.moveToMainWindow');
    await until(
      () => sukashi.viewerOf(uri)?.floating() === false && groups() === 1 && viewerTab(uri),
      'the viewer to be among the other editors again',
    );

    // The preview, with the window button of its page.
    await sukashi.fromPage({ type: 'move', to: 'newWindow' });
    await until(
      () => sukashi.previewFloating() && groups() === 2 && previewGroup()?.tabs.length === 1,
      'the preview to be alone in a window of its own',
    );
    assert.equal(state()?.status, 'ok');
    await sukashi.fromPage({ type: 'move', to: 'mainWindow' });
    await until(() => !sukashi.previewFloating() && groups() === 1 && previewGroup(), 'the preview to come back');

    // Closing the viewer stops what ran behind it.
    const tab = viewerTab(uri)?.tab;
    assert.ok(tab);
    await vscode.window.tabGroups.close(tab);
    await until(() => sukashi.viewerOf(uri) === null, 'the viewer to be gone');
    assert.ok(sukashi.currentSession(), 'the preview runs on');
  });

  it('stops the engine when the preview is closed', async () => {
    const panel = sukashi.previewPanel();
    assert.ok(panel);
    panel.dispose();
    await until(() => sukashi.currentSession() === null, 'the session to stop');
    assert.equal(sukashi.previewPanel(), null);
    assert.equal(sukashi.problems().length, 0);
  });
});
