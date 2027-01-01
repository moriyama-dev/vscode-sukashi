// Ties the pieces together inside the editor: the session that builds the
// model, the preview panel that draws it, the Problems list, and the optional
// local API. The session only runs while something uses it (an open preview or
// the local API), so the extension costs nothing until then.

import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';

import { Bridge, type BridgeServices } from '../core/bridge';
import { PART_MODULE } from '../core/builder';
import { type Engine, resolveEngine } from '../core/engine';
import { type IdStore, openIdStore } from '../core/ids';
import { IDLE, isSukashiListening, type LocalApi, startLocalApi } from '../core/local-api';
import { type MarkStore, openMarkStore } from '../core/marks';
import { openTimeStore, type TimeStore } from '../core/times';
import { renderPage, viewerStrings } from '../core/page';
import { openPrintLists, type PrintLists } from '../core/print-list';
import { parseProblems, type Problem } from '../core/problems';
import { Session } from '../core/session';
import { findBambuStudio, type Program, startProgram } from '../core/slicer';
import { defaultStateDir } from '../core/state-file';
import { parsePrintSettings, type PrintSettings } from '../shared/printers';
import {
  DEFAULT_UI,
  type HostMessage,
  type PrintList,
  type SavedView,
  type Snapshot,
  type UiPrefs,
  type WindowPlace,
} from '../shared/protocol';
import { WorkspaceSource } from './workspace-source';

export const VIEW_TYPE = 'sukashi.preview';
/** The viewer of one file: what a .scad file opens in when Sukashi is chosen as its editor. */
export const EDITOR_TYPE = 'sukashi.viewer';
/** How long a page may take to become the active editor, or to arrive in another window. */
const MOVE_MS = 3000;
const VIEWS_KEY = 'views';
const UI_KEY = 'ui';
const MAX_VIEWS = 200;
const API_RETRY_MS = 5000;

function scadPath(uri: vscode.Uri | undefined): string | null {
  return uri?.scheme === 'file' && uri.fsPath.toLowerCase().endsWith('.scad') ? uri.fsPath : null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One page that draws a model: the preview, or the viewer of one file. */
class Screen {
  bridge: Promise<Bridge> = Promise.reject(new Error('not connected'));
  /** The session of a viewer of one file, while it is being started and once it runs. The preview uses the controller's. */
  session: Promise<Session> | null = null;
  live: Session | null = null;
  /** Stands for the latest start of that session. */
  run: object | null = null;
  watch: { dispose(): void } | null = null;
  /** Whether the page was given a window of its own, and has not been moved by hand since. */
  floating = false;
  /** The column the page was in before that. */
  origin: vscode.ViewColumn | undefined;
  /** Whether the page can draw; null until it has started. */
  webgl: boolean | null = null;
  private started = false;
  private reloadExpectedUntil = 0;
  private column: vscode.ViewColumn | undefined;
  private wasHidden = false;

  constructor(
    readonly panel: vscode.WebviewPanel,
    /** The file this page is the editor of, or null for the preview. */
    readonly uri: vscode.Uri | null,
  ) {
    this.bridge.catch(() => undefined);
    panel.onDidChangeViewState(() => {
      if (!panel.visible) {
        this.wasHidden = true;
      }
    });
  }

  post(message: HostMessage): void {
    void this.panel.webview.postMessage(message);
  }

  /** The editor loads the page anew when it changes windows. Called before a move that was asked for. */
  expectReload(): void {
    this.reloadExpectedUntil = Date.now() + MOVE_MS;
  }

  /** The page has started, for the first time or again. */
  pageStarted(): void {
    const column = this.panel.viewColumn;
    if (this.started && Date.now() > this.reloadExpectedUntil && !(this.wasHidden && column === this.column)) {
      // Loaded again without being hidden in between: the user moved it to another window.
      // Which window it is in now cannot be told, so it counts as an ordinary tab again.
      this.floating = false;
    }
    this.started = true;
    this.wasHidden = false;
    this.column = column;
    this.tellFloating();
  }

  tellFloating(): void {
    this.post({ type: 'floating', floating: this.floating });
  }
}

export class Controller implements vscode.Disposable {
  private starting: Promise<Session> | null = null;
  private session: Session | null = null;
  private sessionWatch: { dispose(): void } | null = null;
  private connection: Screen | null = null;
  /** The viewers of single files, one per open tab. */
  private readonly viewers = new Set<Screen>();
  private lastActive: Screen | null = null;
  private engine: Promise<Engine> | null = null;
  private stores: Promise<{ ids: IdStore; marks: MarkStore; times: TimeStore }> | null = null;
  /** What each session has to say in the Problems list, by file. */
  private readonly problemsBy = new Map<Session, Map<string, vscode.Diagnostic[]>>();
  private readonly prints: PrintLists;
  private api: LocalApi | null = null;
  private apiTimer: NodeJS.Timeout | null = null;
  private apiNote = '';
  private disposed = false;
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

  /** Finds and starts Bambu Studio. The tests replace it, so that they do not open a program on the person's screen. */
  bambuStudio: {
    find(configured: string): Promise<Program | null>;
    start(program: Program, files: string[]): Promise<void>;
  } = { find: (configured) => findBambuStudio(configured), start: (program, files) => startProgram(program, files) };

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.prints = openPrintLists(path.join(context.globalStorageUri.fsPath, 'print-lists'), this.log);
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
      vscode.window.registerCustomEditorProvider(
        EDITOR_TYPE,
        {
          openCustomDocument: (uri: vscode.Uri): vscode.CustomDocument => ({ uri, dispose: () => undefined }),
          resolveCustomEditor: (document: vscode.CustomDocument, panel: vscode.WebviewPanel): void =>
            this.openViewer(document.uri, panel),
        },
        { supportsMultipleEditorsPerDocument: false },
      ),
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
    const file = scadPath(uri) ?? this.activeFile();
    this.reveal(file);
    if (file) {
      await (await this.ensureSession(file)).show(file);
    }
  }

  /** Shows one file and holds the preview on it, whatever else is saved. */
  async showOnlyThisFile(uri?: vscode.Uri): Promise<void> {
    const file = scadPath(uri) ?? this.activeFile();
    if (!file) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a .scad file first, then run this command again.'));
      return;
    }
    this.reveal(file);
    await (await this.ensureSession(file)).show(file, true);
  }

  /** The .scad file the user is looking at: in a text editor, or in a viewer of its own. */
  private activeFile(): string | null {
    const viewer = [...this.viewers].find((screen) => screen.panel.active);
    return scadPath(viewer?.uri ?? undefined) ?? scadPath(vscode.window.activeTextEditor?.document.uri);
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

  /** The OpenSCAD every session uses. It is started once and looked for again after a failure. */
  private ensureEngine(): Promise<Engine> {
    if (!this.engine) {
      const nativePath = vscode.workspace.getConfiguration('sukashi').get<string>('openscadPath', '').trim() || null;
      const engine = resolveEngine({
        bundledPath: this.context.asAbsolutePath(path.join('engine', 'openscad.cjs')),
        nativePath,
      });
      this.engine = engine;
      engine.then(
        (found) =>
          this.log(`engine: OpenSCAD ${found.version} (${found.kind === 'wasm' ? 'built in' : (nativePath ?? '')})`),
        () => {
          if (this.engine === engine) {
            this.engine = null;
          }
        },
      );
    }
    return this.engine;
  }

  /** A session of its own for whoever asks: the preview, or the viewer of one file. */
  private async newSession(follow: boolean): Promise<Session> {
    const engine = await this.ensureEngine();
    this.stores ??= (async () => {
      const stateDir = defaultStateDir();
      return {
        ids: await openIdStore(stateDir, this.log),
        marks: openMarkStore(stateDir, this.log),
        times: openTimeStore(stateDir, this.log),
      };
    })();
    const { ids, marks, times } = await this.stores;
    const session = await Session.create({
      engine,
      ids,
      marks,
      times,
      source: new WorkspaceSource(),
      follow,
      log: this.log,
    });
    if (this.disposed) {
      await session.dispose();
      throw new Error('The extension was stopped.');
    }
    return session;
  }

  private async startSession(first: string | null): Promise<Session> {
    const session = await this.newSession(this.follow());
    this.session = session;
    this.sessionWatch = session.onDidChange((state) => this.onState(session, state));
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
    const session = await starting?.catch(() => null);
    if (session) {
      this.forgetProblems(session);
      await session.dispose();
    }
  }

  /** Stops the session when neither a preview nor the local API uses it. */
  private stopIfUnused(): void {
    if (!this.connection && !this.api) {
      void this.stopSession();
    }
  }

  /** Starts again with the current settings (another OpenSCAD was chosen). */
  private async restart(): Promise<void> {
    this.engine = null;
    for (const viewer of this.viewers) {
      await this.stopViewer(viewer);
      this.startViewer(viewer);
    }
    if (!this.starting) {
      return;
    }
    const shown = this.session?.snapshot().path ?? null;
    const screen = this.connection;
    await this.disconnect();
    await this.stopSession();
    if (screen) {
      this.connect(screen, shown);
    } else if (this.api) {
      void this.ensureSession(shown).catch(() => undefined);
    }
  }

  private onState(session: Session, state: Snapshot): void {
    const panel = session === this.session ? this.connection?.panel : undefined;
    if (panel) {
      const name = state.path ? path.basename(state.path) : null;
      panel.title = name ? `Sukashi: ${name}` : 'Sukashi';
    }
    this.showProblems(session, state);
  }

  // ---- problems ---------------------------------------------------------------

  private showProblems(session: Session, state: Snapshot): void {
    if (state.status === 'building') {
      return; // what the last build said stays until the new one has finished
    }
    const byFile = new Map<string, vscode.Diagnostic[]>();
    this.problemsBy.set(session, byFile);
    if (!state.path || state.status === 'idle') {
      this.publishProblems();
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
    this.publishProblems();
  }

  private forgetProblems(session: Session): void {
    if (this.problemsBy.delete(session)) {
      this.publishProblems();
    }
  }

  /** Puts what every session found into the one list. Two pages on the same model say a thing once. */
  private publishProblems(): void {
    const merged = new Map<string, vscode.Diagnostic[]>();
    for (const byFile of this.problemsBy.values()) {
      for (const [file, found] of byFile) {
        const list = merged.get(file) ?? [];
        for (const diagnostic of found) {
          const same = (other: vscode.Diagnostic): boolean =>
            other.range.start.line === diagnostic.range.start.line &&
            other.message === diagnostic.message &&
            other.severity === diagnostic.severity;
          if (!list.some(same)) {
            list.push(diagnostic);
          }
        }
        merged.set(file, list);
      }
    }
    this.diagnostics.clear();
    for (const [file, list] of merged) {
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
    const screen = new Screen(panel, null);
    this.wire(screen);
    panel.onDidDispose(() => {
      this.forgetScreen(screen);
      if (this.connection === screen) {
        void this.disconnect().then(() => this.stopIfUnused());
      }
    });
    this.connect(screen, first);
    panel.webview.html = this.html(panel.webview, false);
  }

  /** What the preview and a viewer have in common: the page's rights, its messages, and which page was used last. */
  private wire(screen: Screen): void {
    const panel = screen.panel;
    panel.webview.options = this.webviewOptions();
    panel.webview.onDidReceiveMessage((message: unknown) => void this.fromScreen(screen, message));
    if (panel.active) {
      this.lastActive = screen;
    }
    panel.onDidChangeViewState(() => {
      if (panel.active) {
        this.lastActive = screen;
      }
    });
  }

  /** Carries out what a page asks for. */
  private async fromScreen(screen: Screen, message: unknown): Promise<void> {
    if (!this.screens().includes(screen)) {
      return;
    }
    const type = (message as { type?: unknown } | null)?.type;
    let bridge: Bridge;
    try {
      bridge = await screen.bridge;
    } catch (err) {
      // Nothing runs behind this page. Say why, where the user is looking.
      if (type === 'ready') {
        const error = (err as Error).message;
        screen.post({ type: 'state', state: { ...IDLE, status: 'error', error }, view: null });
      }
      return;
    }
    await bridge.handle(message);
    if (type === 'addMark' || type === 'removeMark') {
      this.marksChanged(screen);
    }
  }

  private forgetScreen(screen: Screen): void {
    if (this.lastActive === screen) {
      this.lastActive = null;
    }
  }

  /** Every page that is open: the preview and the viewers. */
  private screens(): Screen[] {
    return this.connection ? [this.connection, ...this.viewers] : [...this.viewers];
  }

  private sessionOf(screen: Screen): Session | null {
    return screen === this.connection ? this.session : screen.live;
  }

  /** A mark was put or removed on one page: the other pages on the same model show it too. */
  private marksChanged(screen: Screen): void {
    const own = this.sessionOf(screen);
    const model = own?.snapshot().model?.path;
    if (!model) {
      return;
    }
    const others = new Set([this.session, ...[...this.viewers].map((viewer) => viewer.live)]);
    for (const other of others) {
      if (other && other !== own && other.snapshot().model?.path === model) {
        void other.refreshMarks().catch(() => undefined);
      }
    }
  }

  private connect(screen: Screen, first: string | null): void {
    screen.bridge = this.ensureSession(first).then((session) => {
      const made = new Bridge(session, (message) => screen.post(message), this.services(screen), this.log);
      made.refresh();
      return made;
    });
    screen.bridge.catch((err: Error) => this.startFailed(screen, err));
    this.connection = screen;
  }

  /** The engine did not start. Say so on the page, where the user is looking, and offer the log. */
  private startFailed(screen: Screen, err: Error): void {
    screen.post({ type: 'state', state: { ...IDLE, status: 'error', error: err.message }, view: null });
    const showLog = vscode.l10n.t('Show Log');
    void vscode.window
      .showErrorMessage(vscode.l10n.t('Sukashi could not start OpenSCAD: {0}', err.message), showLog)
      .then((choice) => {
        if (choice === showLog) {
          this.output.show();
        }
      });
  }

  private async disconnect(): Promise<void> {
    const screen = this.connection;
    this.connection = null;
    if (screen) {
      screen.webgl = null;
      const bridge = await screen.bridge.catch(() => null);
      bridge?.dispose();
    }
  }

  // ---- the viewer of one file ---------------------------------------------------

  /** A .scad file was opened with Sukashi as its editor: the tab shows that file, and stays on it. */
  private openViewer(uri: vscode.Uri, panel: vscode.WebviewPanel): void {
    const screen = new Screen(panel, uri);
    this.viewers.add(screen);
    this.wire(screen);
    panel.onDidDispose(() => {
      this.viewers.delete(screen);
      this.forgetScreen(screen);
      void this.stopViewer(screen);
    });
    this.startViewer(screen);
    panel.webview.html = this.html(panel.webview, true);
  }

  private startViewer(screen: Screen): void {
    const file = scadPath(screen.uri ?? undefined);
    // A start that was overtaken (the viewer was closed, or started again) cleans up after itself.
    const run = {};
    screen.run = run;
    const session = (async (): Promise<Session> => {
      if (!file) {
        throw new Error(vscode.l10n.t('Sukashi shows .scad files that are on a disk. This one is not.'));
      }
      const made = await this.newSession(false);
      if (!this.viewers.has(screen) || screen.run !== run) {
        await made.dispose();
        throw new Error('The viewer was closed.');
      }
      screen.live = made;
      screen.watch = made.onDidChange((state) => this.showProblems(made, state));
      void made.show(file, true).catch(() => undefined);
      return made;
    })();
    screen.session = session;
    screen.bridge = session.then((made) => {
      const bridge = new Bridge(made, (message) => screen.post(message), this.services(screen), this.log, true);
      bridge.refresh();
      return bridge;
    });
    screen.bridge.catch((err: Error) => {
      if (file && this.viewers.has(screen)) {
        this.startFailed(screen, err);
      }
    });
  }

  private async stopViewer(screen: Screen): Promise<void> {
    const session = screen.session;
    const bridge = screen.bridge;
    screen.session = null;
    screen.run = null;
    screen.live = null;
    screen.watch?.dispose();
    screen.watch = null;
    (await bridge.catch(() => null))?.dispose();
    const made = await session?.catch(() => null);
    if (made) {
      this.forgetProblems(made);
      await made.dispose();
    }
  }

  // ---- a window of its own ------------------------------------------------------

  /** Moves a page into a window of its own, or back among the other editors. */
  async move(to: WindowPlace, screen: Screen | null = this.target(to)): Promise<void> {
    if (!screen || !this.screens().includes(screen)) {
      return;
    }
    if (to === 'newWindow') {
      await this.moveToNewWindow(screen);
    } else {
      await this.moveToMainWindow(screen);
    }
  }

  /**
   * The page a command is about: one that can make the move (only a page in a window
   * of its own can come back), and of those the one in front, or else the one used last.
   */
  private target(to: WindowPlace): Screen | null {
    const able = this.screens().filter((screen) => screen.floating === (to === 'mainWindow'));
    return (
      able.find((screen) => screen.panel.active) ??
      (this.lastActive && able.includes(this.lastActive) ? this.lastActive : null) ??
      (able.length === 1 ? able[0] : null)
    );
  }

  private async moveToNewWindow(screen: Screen): Promise<void> {
    // The editor's command for this acts on the active editor, so the page has to be it.
    const inFront = (): boolean => this.screens().includes(screen) && screen.panel.active;
    if (!inFront()) {
      try {
        screen.panel.reveal();
      } catch {
        return; // the page was closed in the meantime
      }
    }
    const deadline = Date.now() + MOVE_MS;
    while (!inFront() && Date.now() < deadline) {
      await sleep(50);
    }
    if (!inFront()) {
      this.output.warn('A page did not become the active editor, so it was not moved.');
      return;
    }
    this.log('moving a page into a window of its own');
    screen.origin = screen.panel.viewColumn;
    screen.floating = true;
    screen.expectReload();
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
    screen.tellFloating();
  }

  /** Back among the other editors: into the group the page came from when that is still there, else into the first. */
  private async moveToMainWindow(screen: Screen): Promise<void> {
    const column = screen.panel.viewColumn;
    const origin = screen.origin;
    // The groups of the main window are numbered before those of the other windows.
    const target = origin !== undefined && column !== undefined && origin < column ? origin : vscode.ViewColumn.One;
    this.log('moving a page back to the main window');
    screen.floating = false;
    screen.expectReload();
    if (screen.uri) {
      // A file has one viewer only, so opening it in a group moves the viewer it already has.
      const uri = screen.uri.toString();
      const tab = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .find((candidate) => {
          const input: unknown = candidate.input;
          return (
            input instanceof vscode.TabInputCustom && input.viewType === EDITOR_TYPE && input.uri.toString() === uri
          );
        });
      await vscode.commands.executeCommand('vscode.openWith', screen.uri, EDITOR_TYPE, {
        viewColumn: target,
        preview: tab?.isPreview ?? false,
      });
    } else {
      screen.panel.reveal(target);
    }
    screen.tellFloating();
  }

  private html(webview: vscode.Webview, fixed: boolean): string {
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const nonce = randomBytes(16).toString('base64');
    return renderPage({
      scriptSrc: webview.asWebviewUri(vscode.Uri.joinPath(dist, 'viewer.js')).toString(),
      styleSrc: webview.asWebviewUri(vscode.Uri.joinPath(dist, 'viewer.css')).toString(),
      boot: {
        strings: viewerStrings((english) => vscode.l10n.t(english)),
        ui: { ...DEFAULT_UI, ...this.context.globalState.get<Partial<UiPrefs>>(UI_KEY) },
        fixed,
        print: this.printSettings(),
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

  private printSettings(): PrintSettings {
    const config = vscode.workspace.getConfiguration('sukashi.print');
    return parsePrintSettings({
      printer: config.get('printer'),
      size: config.get('size'),
      layFlat: config.get('layFlat'),
      split: config.get('split'),
    });
  }

  /**
   * Starts Bambu Studio with the files that `write` puts into the folder of a model. The folder is kept
   * with the extension's own data, so that nothing appears among the user's files.
   */
  private async handToBambuStudio(
    model: string,
    title: string,
    write: (folder: string) => Promise<string[]>,
  ): Promise<string[]> {
    const configured = vscode.workspace.getConfiguration('sukashi').get<string>('bambuStudioPath', '').trim();
    const program = await this.bambuStudio.find(configured);
    if (!program) {
      throw new Error(
        configured
          ? vscode.l10n.t('Bambu Studio was not found at {0}. Check the setting "sukashi.bambuStudioPath".', configured)
          : vscode.env.remoteName
            ? vscode.l10n.t(
                'Bambu Studio was not found on the computer this folder is on. Use "Save 3MF" and open the file on your own computer.',
              )
            : vscode.l10n.t(
                'Bambu Studio was not found on this computer. Install it, or put its path in the setting "sukashi.bambuStudioPath".',
              ),
      );
    }
    const root = path.join(this.context.globalStorageUri.fsPath, 'bambu-studio');
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: vscode.l10n.t('Sukashi: opening {0} in Bambu Studio', title),
      },
      async () => {
        await rm(path.join(root, `${model}.3mf`), { force: true }); // what version 0.2.0 wrote
        const files = await write(path.join(root, model));
        await this.bambuStudio.start(program, files);
        return files;
      },
    );
  }

  private services(screen: Screen): BridgeServices {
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
      openInBambuStudio: (model, parts) =>
        // One folder per model name, filled again on every click, with one file per part:
        // Bambu Studio names each object after its file.
        this.handToBambuStudio(model, model, async (folder) => {
          const files = parts.map((part) => path.join(folder, `${part.name}.stl`));
          await rm(folder, { recursive: true, force: true });
          await mkdir(folder, { recursive: true });
          await Promise.all(parts.map((part, index) => copyFile(part.mesh, files[index])));
          return files;
        }),
      openPlate: async (model, name, data) => {
        const [file] = await this.handToBambuStudio(model, name, async (folder) => {
          const target = path.join(folder, `${name}.3mf`);
          await mkdir(folder, { recursive: true });
          await writeFile(target, data);
          return [target];
        });
        return file;
      },
      prints: this.prints,
      printSettings: () => this.printSettings(),
      savePrintSettings: async (settings) => {
        const config = vscode.workspace.getConfiguration('sukashi.print');
        const now = this.printSettings();
        for (const key of ['printer', 'size', 'layFlat', 'split'] as const) {
          if (JSON.stringify(now[key]) !== JSON.stringify(settings[key])) {
            await config.update(key, settings[key], vscode.ConfigurationTarget.Global);
          }
        }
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
      move: (to) => void this.move(to, screen),
      ready: (webgl) => {
        screen.webgl = webgl;
        screen.pageStarted();
        if (!webgl) {
          this.output.warn('The preview cannot draw: WebGL is not available.');
        }
        if (screen === this.connection) {
          for (const waiter of this.pageWaiters.splice(0)) {
            waiter(webgl);
          }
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
    const webgl = this.connection?.webgl ?? null;
    if (webgl !== null) {
      return Promise.resolve(webgl);
    }
    return new Promise((resolve) => this.pageWaiters.push(resolve));
  }

  /** Does what the page inside the preview would ask for. */
  async fromPage(message: unknown): Promise<void> {
    if (this.connection) {
      await this.fromScreen(this.connection, message);
    }
  }

  /** The viewer of one file, as far as the tests look at it. */
  viewerOf(uri: vscode.Uri): {
    snapshot(): Snapshot | null;
    ready(): boolean | null;
    floating(): boolean;
    fromPage(message: unknown): Promise<void>;
  } | null {
    const screen = [...this.viewers].find((viewer) => viewer.uri?.toString() === uri.toString());
    return screen
      ? {
          snapshot: () => screen.live?.snapshot() ?? null,
          ready: () => screen.webgl,
          floating: () => screen.floating,
          fromPage: (message) => this.fromScreen(screen, message),
        }
      : null;
  }

  /** The print list of the model in the preview. */
  printList(): Promise<PrintList | null> {
    const model = this.session?.snapshot().model?.path;
    return model ? this.prints.get(model, this.printSettings()) : Promise.resolve(null);
  }

  previewFloating(): boolean {
    return this.connection?.floating ?? false;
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
    await Promise.all([...this.viewers].map((viewer) => this.stopViewer(viewer)));
    this.viewers.clear();
  }

  dispose(): void {
    void this.stop();
    for (const subscription of this.subscriptions.splice(0)) {
      subscription.dispose();
    }
  }
}
