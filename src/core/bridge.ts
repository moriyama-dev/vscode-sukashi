// Sits between a session and one page that draws it: sends the page every new
// state, and carries out what the page asks for. The parts that need the
// editor (clipboard, save dialogs, remembered settings) come in as services,
// so the same code runs inside VS Code and in the browser test.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { HostMessage, SavedView, Snapshot, UiPrefs, Vec3 } from '../shared/protocol';
import type { Session } from './session';
import { isRecord, type Log } from './state-file';

export interface BridgeServices {
  copy(text: string): Promise<boolean>;
  /** Asks where to save, then writes there. Returns the place, or null when the user cancelled. */
  saveFile(
    suggested: { name: string; ext: 'stl' | '3mf'; near: string },
    write: (target: string) => Promise<void>,
  ): Promise<string | null>;
  loadView(modelPath: string): SavedView | null;
  saveView(modelPath: string, view: SavedView): void;
  saveUi(ui: UiPrefs): void;
  setFollow(follow: boolean): void;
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

export class Bridge {
  private readonly subscription: { dispose(): void };

  constructor(
    private readonly session: Session,
    private readonly post: (message: HostMessage) => void,
    private readonly services: BridgeServices,
    private readonly log: Log = () => {},
  ) {
    this.subscription = session.onDidChange((state) => this.sendState(state));
  }

  dispose(): void {
    this.subscription.dispose();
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
        if (typeof message.path === 'string' && session.snapshot().files.some((file) => file.path === message.path)) {
          await session.show(message.path);
        }
        return;
      case 'setFollow':
        this.services.setFollow(message.follow === true);
        return;
      case 'unpin':
        await session.unpin();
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
      const name = safeFileName(path.basename(model.path, path.extname(model.path)));
      const saved = await this.services.saveFile({ name, ext: '3mf', near: model.path }, (target) =>
        this.session.exportModel(target),
      );
      this.post({ type: 'saved', what: '3mf', path: saved, error: null });
    } catch (err) {
      this.post({ type: 'saved', what: '3mf', path: null, error: (err as Error).message });
    }
  }
}
