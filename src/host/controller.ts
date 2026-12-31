// Ties the pieces together inside the editor: the session that builds the
// model, the preview panel that draws it, the Problems list, and the optional
// local API. The session only runs while something uses it (an open preview or
// the local API), so the extension costs nothing until then.

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import * as vscode from 'vscode';

import { Bridge, type BridgeServices } from '../core/bridge';
import { PART_MODULE } from '../core/builder';
import { resolveEngine } from '../core/engine';
import { openIdStore } from '../core/ids';
import { IDLE, isSukashiListening, type LocalApi, startLocalApi } from '../core/local-api';
import { openMarkStore } from '../core/marks';
import { renderPage, viewerStrings } from '../core/page';
import { parseProblems, type Problem } from '../core/problems';
import { Session } from '../core/session';
import { defaultStateDir } from '../core/state-file';
import { DEFAULT_UI, type HostMessage, type SavedView, type Snapshot, type UiPrefs } from '../shared/protocol';
import { WorkspaceSource } from './workspace-source';

export const VIEW_TYPE = 'sukashi.preview';
const VIEWS_KEY = 'views';
const UI_KEY = 'ui';
const MAX_VIEWS = 200;
const API_RETRY_MS = 5000;

function scadPath(uri: vscode.Uri | undefined): string | null {
  return uri?.scheme === 'file' && uri.fsPath.toLowerCase().endsWith('.scad') ? uri.fsPath : null;
}

interface Connection {
  panel: vscode.WebviewPanel;
  bridge: Promise<Bridge>;
}

export class Controller implements vscode.Disposable {
  private starting: Promise<Session> | null = null;
  private session: Session | null = null;
  private sessionWatch: { dispose(): void } | null = null;
  private connection: Connection | null = null;
  private api: LocalApi | null = null;
  private apiTimer: NodeJS.Timeout | null = null;
  private apiNote = '';
  private disposed = false;
  private pageWebgl: boolean | null = null;
  private pageWaiters: ((webgl: boolean) => void)[] = [];
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('sukashi');
  private readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  private readonly subscriptions: vscode.Disposable[] = [];

  /** Asks where to save a file. The tests replace it, because a dialog cannot be pressed from a test. */
  chooseSaveTarget: (suggested: vscode.Uri, filters: Record<string, string[]>) => Thenable<vscode.Uri | undefined> = (
    suggested,
    filters,
  ) => vscode.window.showSaveDialog({ defaultUri: suggested, filters });

  /** Puts text on the clipboard. The tests replace it, so that they leave the person's own clipboard alone. */
  writeClipboard: (text: string) => Thenable<void> = (text) => vscode.env.clipboard.writeText(text);

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.statusItem.command = 'sukashi.showLog';
    this.subscriptions.push(
      this.diagnostics,
      this.statusItem,
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: (panel, state: unknown) => {
          const saved = state as { path?: unknown } | null;
          this.attach(panel, typeof saved?.path === 'string' ? saved.path : null);
          return Promise.resolve();
        },
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('sukashi.followSavedFiles')) {
          this.session?.setFollow(this.follow());
        }
        if (event.affectsConfiguration('sukashi.openscadPath')) {
          void this.restart();
        }
        if (event.affectsConfiguration('sukashi.localApi')) {
          void this.syncApi();
        }
      }),
    );
    void this.syncApi();
  }

  private readonly log = (line: string): void => this.output.info(line);

  private follow(): boolean {
    return vscode.workspace.getConfiguration('sukashi').get<boolean>('followSavedFiles', true);
  }

  // ---- commands ---------------------------------------------------------------

  /** Opens the preview beside the editor. With a file (or a .scad file in the active editor), shows that file. */
  async openPreview(uri?: vscode.Uri): Promise<void> {
    const file = scadPath(uri) ?? scadPath(vscode.window.activeTextEditor?.document.uri);
    this.reveal(file);
    if (file) {
      await (await this.ensureSession(file)).show(file);
    }
  }

  /** Shows one file and holds the preview on it, whatever else is saved. */
  async showOnlyThisFile(uri?: vscode.Uri): Promise<void> {
    const file = scadPath(uri) ?? scadPath(vscode.window.activeTextEditor?.document.uri);
    if (!file) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a .scad file first, then run this command again.'));
      return;
    }
    this.reveal(file);
    await (await this.ensureSession(file)).show(file, true);
  }

  /** Lets go of a held file and follows saved files again. */
  async followSavedFiles(): Promise<void> {
    await vscode.workspace
      .getConfiguration('sukashi')
      .update('followSavedFiles', true, vscode.ConfigurationTarget.Global);
    this.session?.setFollow(this.follow());
    await this.session?.unpin();
  }

  /** Puts the part() helper at the top of the .scad file in the active editor. */
  async insertPartModule(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !scadPath(editor.document.uri)) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a .scad file first, then run this command again.'));
      return;
    }
    if (/^\s*module\s+part\s*\(/m.test(editor.document.getText())) {
      void vscode.window.showInformationMessage(vscode.l10n.t('This file already has a part() module.'));
      return;
    }
    const comment = vscode.l10n.t('Names the parts for Sukashi. Wrap each part: part("lid", "SteelBlue") { ... }');
    await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), `// ${comment}\n${PART_MODULE}\n`));
  }

  // ---- the session ------------------------------------------------------------

  /** The running session, starting it if needed. `first` is the file to show when it has to be started. */
  private ensureSession(first?: string | null): Promise<Session> {
    if (!this.starting) {
      const starting = this.startSession(first ?? null);
      this.starting = starting;
      starting.catch((err: Error) => {
        if (this.starting === starting) {
          this.starting = null;
        }
        this.output.error(`The preview could not start: ${err.message}`);
      });
    }
    return this.starting;
  }

  private async startSession(first: string | null): Promise<Session> {
    const config = vscode.workspace.getConfiguration('sukashi');
    const nativePath = config.get<string>('openscadPath', '').trim() || null;
    const engine = await resolveEngine({
      bundledPath: this.context.asAbsolutePath(path.join('engine', 'openscad.cjs')),
      nativePath,
    });
    this.log(`engine: OpenSCAD ${engine.version} (${engine.kind === 'wasm' ? 'built in' : (nativePath ?? '')})`);
    const stateDir = defaultStateDir();
    const session = await Session.create({
      engine,
      ids: await openIdStore(stateDir, this.log),
      marks: openMarkStore(stateDir, this.log),
      source: new WorkspaceSource(),
      follow: this.follow(),
      log: this.log,
    });
    if (this.disposed) {
      await session.dispose();
      throw new Error('The extension was stopped.');
    }
    this.session = session;
    this.sessionWatch = session.onDidChange((state) => this.onState(state));
    // Nothing is on screen yet: show the given file, or else the model that was saved last.
    void (first ? session.show(first) : session.reload()).catch(() => undefined);
    return session;
  }

  private async stopSession(): Promise<void> {
    const starting = this.starting;
    this.starting = null;
    this.sessionWatch?.dispose();
    this.sessionWatch = null;
    this.session = null;
    this.diagnostics.clear();
    const session = await starting?.catch(() => null);
    await session?.dispose();
  }

  /** Stops the session when neither a preview nor the local API uses it. */
  private stopIfUnused(): void {
    if (!this.connection && !this.api) {
      void this.stopSession();
    }
  }

  /** Starts again with the current settings (another OpenSCAD was chosen). */
  private async restart(): Promise<void> {
    if (!this.starting) {
      return;
    }
    const shown = this.session?.snapshot().path ?? null;
    const panel = this.connection?.panel;
    await this.disconnect();
    await this.stopSession();
    if (panel) {
      this.connect(panel, shown);
    } else if (this.api) {
      void this.ensureSession(shown).catch(() => undefined);
    }
  }

  private onState(state: Snapshot): void {
    const panel = this.connection?.panel;
    if (panel) {
      const name = state.path ? path.basename(state.path) : null;
      panel.title = name ? `Sukashi: ${name}` : 'Sukashi';
    }
    this.showProblems(state);
  }

  // ---- problems ---------------------------------------------------------------

  private showProblems(state: Snapshot): void {
    if (state.status === 'building') {
      return; // what the last build said stays until the new one has finished
    }
    this.diagnostics.clear();
    if (!state.path || state.status === 'idle') {
      return;
    }
    const problems: Problem[] = [];
    if (state.status === 'error') {
      const text = state.error ?? '';
      problems.push(...parseProblems(text, state.path, 'error'));
      if (!problems.some((problem) => problem.severity === 'error')) {
        // OpenSCAD did not say where: the message goes on the first line of the model.
        const message = text.split('\n').find((line) => line.trim()) ?? 'The model has an error.';
        problems.push({ file: state.path, line: 1, severity: 'error', message });
      }
    }
    problems.push(...parseProblems(state.messages.join('\n'), state.path, 'warning'));

    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const problem of problems) {
      const line = Math.max(0, problem.line - 1);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER),
        problem.message,
        problem.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
      );
      diagnostic.source = 'OpenSCAD';
      const list = byFile.get(problem.file) ?? [];
      // The same line is not listed twice when the error text and the messages both carry it.
      if (!list.some((other) => other.range.start.line === line && other.message === problem.message)) {
        list.push(diagnostic);
      }
      byFile.set(problem.file, list);
    }
    for (const [file, list] of byFile) {
      this.diagnostics.set(vscode.Uri.file(file), list);
    }
  }

  // ---- the preview panel --------------------------------------------------------

  /** Brings the preview on screen, creating it if needed. The editor keeps the keyboard. */
  private reveal(first: string | null): void {
    if (this.connection) {
      this.connection.panel.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      'Sukashi',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      this.webviewOptions(),
    );
    this.attach(panel, first);
  }

  private webviewOptions(): vscode.WebviewOptions {
    return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
  }

  /** Takes over a panel: a new one, or one the editor brought back after a restart. */
  private attach(panel: vscode.WebviewPanel, first: string | null): void {
    if (this.connection) {
      // Only one preview: a second panel that the editor restored is closed.
      panel.dispose();
      return;
    }
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'images', 'icon.png');
    panel.webview.options = this.webviewOptions();
    panel.webview.onDidReceiveMessage((message: unknown) => {
      const connection = this.connection;
      if (connection?.panel === panel) {
        connection.bridge.then(
          (bridge) => bridge.handle(message),
          () => undefined,
        );
      }
    });
    panel.onDidDispose(() => {
      if (this.connection?.panel === panel) {
        void this.disconnect().then(() => this.stopIfUnused());
      }
    });
    this.connect(panel, first);
    panel.webview.html = this.html(panel.webview);
  }

  private connect(panel: vscode.WebviewPanel, first: string | null): void {
    const post = (message: HostMessage): void => {
      void panel.webview.postMessage(message);
    };
    const bridge = this.ensureSession(first).then((session) => {
      const made = new Bridge(session, post, this.services(), this.log);
      made.refresh();
      return made;
    });
    bridge.catch((err: Error) => {
      // The engine did not start. Say so in the preview, where the user is looking.
      post({ type: 'state', state: { ...IDLE, status: 'error', error: err.message }, view: null });
      const showLog = vscode.l10n.t('Show Log');
      void vscode.window
        .showErrorMessage(vscode.l10n.t('Sukashi could not start OpenSCAD: {0}', err.message), showLog)
        .then((choice) => {
          if (choice === showLog) {
            this.output.show();
          }
        });
    });
    this.connection = { panel, bridge };
  }

  private async disconnect(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    this.pageWebgl = null;
    const bridge = await connection?.bridge.catch(() => null);
    bridge?.dispose();
  }

  private html(webview: vscode.Webview): string {
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const nonce = randomBytes(16).toString('base64');
    return renderPage({
      scriptSrc: webview.asWebviewUri(vscode.Uri.joinPath(dist, 'viewer.js')).toString(),
      styleSrc: webview.asWebviewUri(vscode.Uri.joinPath(dist, 'viewer.css')).toString(),
      boot: {
        strings: viewerStrings((english) => vscode.l10n.t(english)),
        ui: { ...DEFAULT_UI, ...this.context.globalState.get<Partial<UiPrefs>>(UI_KEY) },
      },
      lang: vscode.env.language,
      // The page loads its one script and one style sheet from the extension, and nothing else.
      csp: `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'`,
      nonce,
    });
  }

  private views(): Record<string, SavedView> {
    return this.context.workspaceState.get<Record<string, SavedView>>(VIEWS_KEY) ?? {};
  }

  private services(): BridgeServices {
    return {
      copy: async (text) => {
        await this.writeClipboard(text);
        return true;
      },
      saveFile: async (suggested, write) => {
        const folder = path.dirname(suggested.near);
        const target = await this.chooseSaveTarget(
          vscode.Uri.file(path.join(folder, `${suggested.name}.${suggested.ext}`)),
          suggested.ext === 'stl' ? { STL: ['stl'] } : { '3MF': ['3mf'] },
        );
        if (!target) {
          return null;
        }
        // OpenSCAD picks the format by the ending of the name, so a name typed without it gets it.
        const ending = `.${suggested.ext}`;
        const file = target.fsPath.toLowerCase().endsWith(ending) ? target.fsPath : `${target.fsPath}${ending}`;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: vscode.l10n.t('Sukashi: saving {0}', path.basename(file)),
          },
          () => write(file),
        );
        return file;
      },
      loadView: (modelPath) => this.views()[modelPath] ?? null,
      saveView: (modelPath, view) => {
        const views = { ...this.views() };
        delete views[modelPath]; // so that it becomes the newest entry
        views[modelPath] = view;
        const names = Object.keys(views);
        for (const name of names.slice(0, Math.max(0, names.length - MAX_VIEWS))) {
          delete views[name];
        }
        void this.context.workspaceState.update(VIEWS_KEY, views);
      },
      saveUi: (ui) => {
        void this.context.globalState.update(UI_KEY, ui);
      },
      setFollow: (follow) => {
        void vscode.workspace
          .getConfiguration('sukashi')
          .update('followSavedFiles', follow, vscode.ConfigurationTarget.Global)
          .then(() => {
            // A setting of the workspace can outrank the user's: show what is in force.
            this.session?.setFollow(this.follow());
            void this.connection?.bridge.then((bridge) => bridge.refresh());
          });
      },
      ready: (webgl) => {
        this.pageWebgl = webgl;
        if (!webgl) {
          this.output.warn('The preview cannot draw: WebGL is not available.');
        }
        for (const waiter of this.pageWaiters.splice(0)) {
          waiter(webgl);
        }
      },
    };
  }

  // ---- the local API ------------------------------------------------------------

  /** Brings the API in line with the settings: listening, on the chosen port, or off. */
  private async syncApi(): Promise<void> {
    if (this.apiTimer) {
      clearTimeout(this.apiTimer);
      this.apiTimer = null;
    }
    const config = vscode.workspace.getConfiguration('sukashi.localApi');
    const enabled = config.get<boolean>('enabled', false) && !this.disposed;
    const port = config.get<number>('port', 4780);
    if (this.api && (!enabled || this.api.port !== port)) {
      const api = this.api;
      this.api = null;
      await api.close();
      this.log(`local API stopped (port ${api.port})`);
    }
    if (!enabled) {
      this.note('');
      this.statusItem.hide();
      this.stopIfUnused();
      return;
    }
    if (this.api) {
      return;
    }
    try {
      this.api = await startLocalApi({
        port,
        version: (this.context.extension.packageJSON as { version: string }).version,
        log: this.log,
        target: {
          snapshot: () => this.session?.snapshot() ?? null,
          // Both answer when the model has been built, so that the caller can read the result straight away.
          openFile: async (file) => {
            this.reveal(file);
            const session = await this.ensureSession(file);
            await session.show(file, true);
            await session.settled();
          },
          follow: async () => {
            const session = await this.ensureSession();
            await session.unpin();
            await session.settled();
          },
        },
      });
      this.note(`local API listening on http://127.0.0.1:${port}`);
      this.statusItem.text = `$(radio-tower) Sukashi :${port}`;
      this.statusItem.tooltip = vscode.l10n.t(
        'Sukashi answers tools on this computer at http://127.0.0.1:{0} (setting: sukashi.localApi.enabled)',
        port,
      );
      this.statusItem.show();
      void this.ensureSession().catch(() => undefined);
    } catch (err) {
      this.statusItem.hide();
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        // Usually another editor window got there first. It is tried again, so that this window
        // takes over when that one closes.
        const ours = await isSukashiListening(port);
        const first = this.note(
          ours
            ? `local API: port ${port} is held by another Sukashi; waiting for it`
            : `local API: port ${port} is used by another program; waiting for it`,
        );
        if (!ours && first) {
          void vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Sukashi cannot listen on port {0}: another program uses it. Choose another port in the setting "sukashi.localApi.port".',
              port,
            ),
          );
        }
      } else {
        this.note(`local API could not start: ${(err as Error).message}`);
      }
      if (!this.disposed) {
        this.apiTimer = setTimeout(() => void this.syncApi(), API_RETRY_MS);
      }
    }
  }

  /** Writes a line about the API to the log, once per change. Returns true when it was new. */
  private note(line: string): boolean {
    if (line === this.apiNote) {
      return false;
    }
    this.apiNote = line;
    if (line) {
      this.log(line);
    }
    return true;
  }

  // ---- for the tests --------------------------------------------------------------

  currentSession(): Session | null {
    return this.session;
  }

  apiPort(): number | null {
    return this.api?.port ?? null;
  }

  problems(): [vscode.Uri, readonly vscode.Diagnostic[]][] {
    const found: [vscode.Uri, readonly vscode.Diagnostic[]][] = [];
    this.diagnostics.forEach((uri, list) => found.push([uri, list]));
    return found;
  }

  previewPanel(): vscode.WebviewPanel | null {
    return this.connection?.panel ?? null;
  }

  /** Resolves when the page inside the preview has started, with whether it can draw. */
  pageReady(): Promise<boolean> {
    if (this.pageWebgl !== null) {
      return Promise.resolve(this.pageWebgl);
    }
    return new Promise((resolve) => this.pageWaiters.push(resolve));
  }

  /** Does what the page inside the preview would ask for. */
  async fromPage(message: unknown): Promise<void> {
    await (await this.connection?.bridge)?.handle(message);
  }

  async stop(): Promise<void> {
    this.disposed = true;
    if (this.apiTimer) {
      clearTimeout(this.apiTimer);
      this.apiTimer = null;
    }
    const api = this.api;
    this.api = null;
    await api?.close();
    await this.disconnect();
    await this.stopSession();
  }

  dispose(): void {
    void this.stop();
    for (const subscription of this.subscriptions.splice(0)) {
      subscription.dispose();
    }
  }
}
