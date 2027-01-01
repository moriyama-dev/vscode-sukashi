// Sits between a session and one page that draws it: sends the page every new
// state, and carries out what the page asks for. The parts that need the
// editor (clipboard, save dialogs, remembered settings) come in as services,
// so the same code runs inside VS Code and in the browser test.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { bedOf, parsePrintSettings, type PrintSettings } from '../shared/printers';
import type {
  HostMessage,
  ModelInfo,
  PrintList,
  SavedView,
  Snapshot,
  UiPrefs,
  Vec3,
  WindowPlace,
} from '../shared/protocol';
import type { PartMesh, PrintLists } from './print-list';
import type { Session } from './session';
import { isRecord, type Log, serial } from './state-file';

/** A part to hand to another program: the name its file gets (without the ending) and the mesh to copy. */
export interface PartFile {
  name: string;
  mesh: string;
}

export interface BridgeServices {
  copy(text: string): Promise<boolean>;
  /** Asks where to save, then writes there. Returns the place, or null when the user cancelled. */
  saveFile(
    suggested: { name: string; ext: 'stl' | '3mf'; near: string },
    write: (target: string) => Promise<void>,
  ): Promise<string | null>;
  /**
   * Puts the parts where Bambu Studio can read them, one STL file each, then starts Bambu Studio
   * with them. `model` names the folder they go into. Returns the files.
   */
  openInBambuStudio(model: string, parts: PartFile[]): Promise<string[]>;
  /** Writes one print job as a file with this name (without the ending) and starts Bambu Studio with it. */
  openPlate(model: string, name: string, data: Uint8Array): Promise<string>;
  /** The print lists, shared by every page. */
  prints: PrintLists;
  printSettings(): PrintSettings;
  savePrintSettings(settings: PrintSettings): Promise<void>;
  loadView(modelPath: string): SavedView | null;
  saveView(modelPath: string, view: SavedView): void;
  saveUi(ui: UiPrefs): void;
  setFollow(follow: boolean): void;
  /** Moves the page into a window of its own, or back among the other editors. */
  move?(to: WindowPlace): void;
  /** The page has started. `webgl` is false when it cannot draw. */
  ready?(webgl: boolean): void;
}

function isVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  );
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseView(value: unknown): SavedView | null {
  if (!isRecord(value) || !isStrings(value.hidden) || !isStrings(value.glass) || !isRecord(value.cut)) {
    return null;
  }
  const axis = value.cut.axis;
  return {
    hidden: value.hidden,
    glass: value.glass,
    xray: value.xray === true,
    cut: {
      axis: axis === 'x' || axis === 'y' || axis === 'z' ? axis : null,
      t: typeof value.cut.t === 'number' ? Math.min(1, Math.max(0, value.cut.t)) : 0.5,
      flip: value.cut.flip === true,
    },
  };
}

/** A file name made from a part's name: nothing that a file system refuses. */
export function safeFileName(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex -- control characters are exactly what must go
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || 'part';
}

/**
 * File names (without ending) for parts that go into one folder: safe, not too long, and
 * different from each other even where capital letters do not count.
 */
export function partFileNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const base = safeFileName(name).slice(0, 80).trim() || 'part';
    let candidate = base;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
      candidate = `${base} (${n})`;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

/** The name of a model's file without its ending, safe as a file name. */
function modelName(modelPath: string): string {
  return safeFileName(path.basename(modelPath, path.extname(modelPath)));
}

export class Bridge {
  private readonly subscriptions: { dispose(): void }[];
  /** What the page asks of the print list is done in the order it was asked for. */
  private readonly printing = serial();

  constructor(
    private readonly session: Session,
    private readonly post: (message: HostMessage) => void,
    private readonly services: BridgeServices,
    private readonly log: Log = () => {},
    /** True for the viewer of one file: the page cannot switch to another file. */
    private readonly fixed = false,
  ) {
    this.subscriptions = [
      session.onDidChange((state) => this.sendState(state)),
      session.onProgress((progress) => this.post({ type: 'progress', progress })),
    ];
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  /** Sends the page the state as it is now. */
  refresh(): void {
    this.sendState(this.session.snapshot());
  }

  private sendState(state: Snapshot): void {
    this.post({ type: 'state', state, view: state.model ? this.services.loadView(state.model.path) : null });
  }

  /** Carries out one message from the page. Anything malformed is ignored. */
  async handle(message: unknown): Promise<void> {
    if (!isRecord(message) || typeof message.type !== 'string') {
      return;
    }
    try {
      await this.dispatch(message);
    } catch (err) {
      this.log(`${message.type} failed: ${(err as Error).message}`);
    }
  }

  private async dispatch(message: Record<string, unknown>): Promise<void> {
    const session = this.session;
    switch (message.type) {
      case 'ready':
        this.services.ready?.(message.webgl !== false);
        this.sendState(session.snapshot());
        return;
      case 'getMesh': {
        const hash = String(message.hash);
        const file = session.meshFile(hash);
        const data = file ? await readFile(file).catch(() => null) : null;
        this.post({ type: 'mesh', hash, data: data && new Uint8Array(data.buffer, data.byteOffset, data.byteLength) });
        return;
      }
      case 'getFace': {
        const part = String(message.part);
        const hash = String(message.hash);
        const n = Number(message.n);
        this.post({ type: 'face', part, hash, n, triangles: session.markTriangles(part, hash, n) });
        return;
      }
      case 'select':
        if (
          !this.fixed &&
          typeof message.path === 'string' &&
          session.snapshot().files.some((file) => file.path === message.path)
        ) {
          await session.show(message.path);
        }
        return;
      case 'setFollow':
        if (!this.fixed) {
          this.services.setFollow(message.follow === true);
        }
        return;
      case 'unpin':
        if (!this.fixed) {
          await session.unpin();
        }
        return;
      case 'move':
        if (message.to === 'newWindow' || message.to === 'mainWindow') {
          this.services.move?.(message.to);
        }
        return;
      case 'saveView': {
        const view = parseView(message.view);
        if (typeof message.path === 'string' && view) {
          this.services.saveView(message.path, view);
        }
        return;
      }
      case 'saveUi':
        if (isRecord(message.ui)) {
          this.services.saveUi({
            views: message.ui.views !== false,
            actions: message.ui.actions !== false,
            mouse: message.ui.mouse !== false,
          });
        }
        return;
      case 'copy': {
        const text = String(message.text);
        this.post({ type: 'copied', text, ok: await this.services.copy(text).catch(() => false) });
        return;
      }
      case 'saveStl':
        await this.saveStl(String(message.hash), String(message.name));
        return;
      case 'export3mf':
        await this.export3mf();
        return;
      case 'openInBambuStudio':
        await this.openInBambuStudio(isStrings(message.only) ? message.only : null);
        return;
      case 'openPrint':
        await this.print(async (model) => {
          const settings = this.services.printSettings();
          const list = await this.services.prints.get(model.path, settings);
          const shown = this.shown(model, message.only);
          // A list that is under way is never thrown away unasked.
          return list && !this.replaceable(list, shown) ? list : this.makePrint(model, shown, settings);
        });
        return;
      case 'makePrint':
        await this.print((model) =>
          this.makePrint(model, this.shown(model, message.only), this.services.printSettings()),
        );
        return;
      case 'setPrint': {
        const settings = parsePrintSettings(message.settings);
        await this.print(async (model) => {
          const list = await this.services.prints.get(model.path, settings);
          return list ?? this.makePrint(model, this.shown(model, message.only), settings);
        }, settings);
        return;
      }
      case 'sendJob':
        await this.print(async (model) => {
          const { prints } = this.services;
          const id = String(message.job);
          const job = await prints.file(model.path, id);
          if (job) {
            const file = await this.services.openPlate(
              modelName(model.path),
              `${modelName(model.path)}-${job.number}`,
              job.data,
            );
            await prints.sent(model.path, id);
            this.log(`Bambu Studio was started with ${file}`);
          }
          return prints.get(model.path, this.services.printSettings());
        });
        return;
      case 'clearPrint':
        await this.print(async (model) => {
          await this.services.prints.clear(model.path);
          return null;
        });
        return;
      case 'addMark':
        if (typeof message.part === 'string' && typeof message.hash === 'string' && isVec3(message.point)) {
          await session.addMark(message.part, message.hash, Number(message.triangle), message.point);
        }
        return;
      case 'removeMark':
        if (typeof message.part === 'string') {
          await session.removeMark(message.part, Number(message.n));
        }
        return;
      default:
        return;
    }
  }

  /** The parts of the model that are named in `only`, with their meshes. */
  private shown(model: ModelInfo, only: unknown): PartMesh[] {
    const names = new Set(isStrings(only) ? only : []);
    return model.parts
      .filter((part) => names.has(part.name))
      .map(({ name, hash }) => {
        const mesh = this.session.meshFile(hash);
        if (!mesh) {
          throw new Error(`The mesh of ${name} is missing.`);
        }
        return { name, hash, mesh };
      });
  }

  /** Whether a list may make way for what is on screen now: nothing of it was sent, or everything. */
  private replaceable(list: PrintList, shown: PartMesh[]): boolean {
    const key = (parts: { name: string; hash: string }[]): string =>
      JSON.stringify(parts.map(({ name, hash }) => [name, hash]));
    const sent = list.jobs.filter((job) => job.sentAt).length;
    return shown.length > 0 && key(list.parts) !== key(shown) && (sent === 0 || sent === list.jobs.length);
  }

  private async makePrint(model: ModelInfo, parts: PartMesh[], settings: PrintSettings): Promise<PrintList | null> {
    // Without a printer there is nothing to work the jobs out for: the page asks for one.
    return bedOf(settings) && parts.length ? this.services.prints.make(model.path, parts, settings) : null;
  }

  /**
   * Does something with the print list of the model on screen, then tells the page how the list is now.
   * `change` are new settings to keep first.
   */
  private print(step: (model: ModelInfo) => Promise<PrintList | null>, change?: PrintSettings): Promise<void> {
    return this.printing(() => this.printStep(step, change));
  }

  private async printStep(
    step: (model: ModelInfo) => Promise<PrintList | null>,
    change?: PrintSettings,
  ): Promise<void> {
    const model = this.session.snapshot().model;
    let list: PrintList | null;
    let error: string | null = null;
    try {
      if (change) {
        await this.services.savePrintSettings(change);
      }
      list = model && (await step(model));
    } catch (err) {
      error = (err as Error).message;
      this.log(`print list: ${error}`);
      list = model && (await this.services.prints.get(model.path, this.services.printSettings()).catch(() => null));
    }
    this.post({ type: 'print', settings: this.services.printSettings(), list, error });
  }

  private async saveStl(hash: string, name: string): Promise<void> {
    const model = this.session.snapshot().model;
    const mesh = this.session.meshFile(hash);
    if (!model || !mesh || !model.parts.some((part) => part.hash === hash)) {
      return;
    }
    try {
      const data = await readFile(mesh);
      const saved = await this.services.saveFile(
        { name: safeFileName(name), ext: 'stl', near: model.path },
        async (target) => {
          const { writeFile } = await import('node:fs/promises');
          await writeFile(target, data);
        },
      );
      this.post({ type: 'saved', what: 'stl', path: saved, error: null });
    } catch (err) {
      this.post({ type: 'saved', what: 'stl', path: null, error: (err as Error).message });
    }
  }

  private async export3mf(): Promise<void> {
    const model = this.session.snapshot().model;
    if (!model) {
      this.post({ type: 'saved', what: '3mf', path: null, error: 'No model has been built yet.' });
      return;
    }
    try {
      const saved = await this.services.saveFile(
        { name: modelName(model.path), ext: '3mf', near: model.path },
        (target) => this.session.exportModel(target),
      );
      this.post({ type: 'saved', what: '3mf', path: saved, error: null });
    } catch (err) {
      this.post({ type: 'saved', what: '3mf', path: null, error: (err as Error).message });
    }
  }

  /**
   * Hands parts to Bambu Studio, each as a file of its own, so that they arrive as separate
   * objects that can be laid down one by one. `only` names the parts to hand over; null is all.
   */
  private async openInBambuStudio(only: string[] | null): Promise<void> {
    const model = this.session.snapshot().model;
    if (!model) {
      this.post({ type: 'opened', error: 'No model has been built yet.' });
      return;
    }
    const wanted = only ? model.parts.filter((part) => only.includes(part.name)) : model.parts;
    if (!wanted.length) {
      this.post({ type: 'opened', error: 'No part is shown.' });
      return;
    }
    try {
      const names = partFileNames(wanted.map((part) => part.name));
      const parts: PartFile[] = [];
      for (const [index, part] of wanted.entries()) {
        const mesh = this.session.meshFile(part.hash);
        if (!mesh) {
          throw new Error(`The mesh of ${part.name} is missing.`);
        }
        parts.push({ name: names[index], mesh });
      }
      const opened = await this.services.openInBambuStudio(modelName(model.path), parts);
      this.log(`Bambu Studio was started with ${opened.length} file(s) in ${path.dirname(opened[0] ?? '')}`);
      this.post({ type: 'opened', error: null, sent: wanted.length, left: model.parts.length - wanted.length });
    } catch (err) {
      this.post({ type: 'opened', error: (err as Error).message });
    }
  }
}
