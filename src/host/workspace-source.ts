// Where the preview gets its .scad files inside the editor: the opened folders,
// watched by VS Code's own file watcher (which the editor runs anyway), plus
// the folder of the model on screen, for the files that model reads.

import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';

import type { FileSource, ScadFile } from '../core/session';

const MAX_FILES = 500;
const EXCLUDE = '**/{node_modules,.git,.vscode-test}/**';

function isScad(file: string): boolean {
  return file.toLowerCase().endsWith('.scad');
}

/** True for a path that goes through a hidden folder (".git", ".cache"). */
function hasHiddenPart(relative: string): boolean {
  return relative.split(/[\\/]/).some((part) => part.startsWith('.') && part !== '.' && part !== '..');
}

export class WorkspaceSource implements FileSource {
  private known: Promise<Map<string, ScadFile>> | null = null;
  private readonly subscriptions: vscode.Disposable[] = [];
  private around: { dir: string; watcher: vscode.Disposable } | null = null;
  private report: (file: string) => void = () => {};

  async list(): Promise<ScadFile[]> {
    const known = await this.scan();
    return [...known.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  label(file: string): string {
    return vscode.workspace.asRelativePath(file, (vscode.workspace.workspaceFolders?.length ?? 0) > 1);
  }

  start(onChange: (file: string) => void): void {
    this.report = onChange;
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.scad');
    this.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => this.changed(uri)),
      watcher.onDidChange((uri) => this.changed(uri)),
      watcher.onDidDelete((uri) => this.changed(uri)),
      // A file outside the opened folders is noticed when it is saved in the editor.
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (isScad(document.uri.fsPath)) {
          this.changed(document.uri);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.known = null;
      }),
    );
  }

  watchAround(file: string | null): void {
    const dir = file ? path.dirname(file) : null;
    if (dir === (this.around?.dir ?? null)) {
      return;
    }
    this.around?.watcher.dispose();
    this.around = null;
    if (!dir) {
      return;
    }
    // A model reads other files (libraries, STL, SVG) from its folder and the folders inside it.
    // A model kept directly in the home folder is not a reason to watch everything the user owns.
    const deep = dir !== os.homedir() && path.dirname(dir) !== dir;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dir), deep ? '**/*' : '*'),
    );
    const report = (uri: vscode.Uri): void => {
      if (!hasHiddenPart(path.relative(dir, uri.fsPath))) {
        this.changed(uri);
      }
    };
    this.around = {
      dir,
      watcher: vscode.Disposable.from(
        watcher,
        watcher.onDidCreate(report),
        watcher.onDidChange(report),
        watcher.onDidDelete(report),
      ),
    };
  }

  dispose(): void {
    this.around?.watcher.dispose();
    this.around = null;
    for (const subscription of this.subscriptions.splice(0)) {
      subscription.dispose();
    }
    this.report = () => {};
  }

  private scan(): Promise<Map<string, ScadFile>> {
    this.known ??= (async () => {
      const found = new Map<string, ScadFile>();
      const uris = await vscode.workspace.findFiles('**/*.scad', EXCLUDE, MAX_FILES);
      await Promise.all(
        uris.map(async (uri) => {
          const entry = await this.entry(uri);
          if (entry) {
            found.set(entry.path, entry);
          }
        }),
      );
      return found;
    })();
    return this.known;
  }

  /** What the list says about one file, or null when the file is gone or not one of the workspace's models. */
  private async entry(uri: vscode.Uri): Promise<ScadFile | null> {
    if (uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(uri)) {
      return null;
    }
    if (hasHiddenPart(vscode.workspace.asRelativePath(uri, false))) {
      return null;
    }
    const info = await stat(uri.fsPath).catch(() => null);
    return info?.isFile() ? { path: uri.fsPath, label: this.label(uri.fsPath), mtimeMs: info.mtimeMs } : null;
  }

  private changed(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') {
      return;
    }
    const file = uri.fsPath;
    if (!isScad(file) || !this.known) {
      this.report(file);
      return;
    }
    // The list is brought up to date before the change is reported, so whoever asks next sees it.
    const known = this.known;
    void Promise.all([known, this.entry(uri)]).then(([files, entry]) => {
      if (entry) {
        files.set(file, entry);
      } else {
        files.delete(file);
      }
      this.report(file);
    });
  }
}
