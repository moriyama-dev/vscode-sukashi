// The state behind one preview: which file is on screen, its last good build,
// and the marks on it. A session rebuilds the model when a file changes and
// tells its listeners. It knows nothing about VS Code or about the page that
// draws the model.

import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  type MarkInfo,
  markId,
  type ModelInfo,
  type Note,
  type Progress,
  type Snapshot,
  type Vec3,
} from '../shared/protocol';
import { buildModel, type BuildResult, exportWhole } from './builder';
import type { Engine } from './engine';
import { buildTopology, describeFace, faceAt, nearestTriangle, parseStl, type Topology, triangleNormal } from './faces';
import type { IdStore } from './ids';
import type { MarkStore } from './marks';
import type { Log } from './state-file';
import type { TimeStore } from './times';

export interface ScadFile {
  path: string;
  label: string;
  mtimeMs: number;
}

/** Where the .scad files come from and how their changes are noticed. */
export interface FileSource {
  /** The .scad files that can be chosen, the one saved last first. */
  list(): Promise<ScadFile[]>;
  /** What to call a file on screen. */
  label(file: string): string;
  /** Starts reporting every file that changed, with its absolute path. */
  start(onChange: (file: string) => void): void;
  /** The model on screen changed: also watch the files next to it. */
  watchAround(file: string | null): void;
  dispose(): void;
}

export interface SessionOptions {
  engine: Engine;
  ids: IdStore;
  marks: MarkStore;
  /** How long builds took. Without it, the time left is only guessed from the finished parts. */
  times?: TimeStore;
  source: FileSource;
  follow: boolean;
  log?: Log;
}

const DEBOUNCE_MS = 150;
/** A mark holds on to a face that is at most this far (mm) from where it was put. */
const MARK_TOLERANCE = 0.5;

async function exists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

export class Session {
  readonly engine: Engine;
  private readonly ids: IdStore;
  private readonly markStore: MarkStore;
  private readonly times: TimeStore | undefined;
  private readonly source: FileSource;
  private readonly log: Log;

  private files: ScadFile[] = [];
  private current: string | null = null;
  private pinned: string | null = null;
  private follow: boolean;
  private status: Snapshot['status'] = 'idle';
  private running: (Omit<Progress, 'elapsed'> & { since: number }) | null = null;
  private error: string | null = null;
  private messages: string[] = [];
  private notes: Note[] = [];
  private stray = false;
  private lastMs = 0;
  private updatedAt: string | null = null;
  private good: ModelInfo | null = null;
  private marks: MarkInfo[] = [];
  /** The triangles under each mark of the model on screen, by "part\nnumber". */
  private readonly faces = new Map<string, { hash: string; triangles: Uint32Array }>();
  private readonly topologies = new Map<string, Topology>();
  private version = 0;
  private seq = 0;
  private abort: AbortController | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private pendingChange: string | null = null;
  private closed = false;
  /** True from the start of a build until it has finished: an interrupted build leaves it set. */
  private unfinished = false;
  private idle: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private readonly progressListeners = new Set<(progress: Progress) => void>();

  private constructor(
    options: SessionOptions,
    private readonly meshDir: string,
  ) {
    this.engine = options.engine;
    this.ids = options.ids;
    this.markStore = options.marks;
    this.times = options.times;
    this.source = options.source;
    this.follow = options.follow;
    this.log = options.log ?? (() => {});
  }

  static async create(options: SessionOptions): Promise<Session> {
    const meshDir = await mkdtemp(path.join(os.tmpdir(), 'sukashi-'));
    const session = new Session(options, meshDir);
    session.source.start((file) => session.fileChanged(file));
    return session;
  }

  // ---- reading -------------------------------------------------------------

  snapshot(): Snapshot {
    return {
      version: this.version,
      file: this.current ? this.source.label(this.current) : null,
      path: this.current,
      files: this.files.map((file) => ({ path: file.path, label: file.label })),
      follow: this.pinned ? false : this.follow,
      pinned: Boolean(this.pinned),
      status: this.status,
      progress: this.status === 'building' ? this.progress() : null,
      error: this.error,
      messages: this.messages,
      notes: this.notes,
      stray: this.stray,
      ms: this.lastMs,
      updatedAt: this.updatedAt,
      model: this.good,
      marks: this.marks,
      engine: { kind: this.engine.kind, version: this.engine.version },
    };
  }

  onDidChange(listener: (snapshot: Snapshot) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Hears how far a build has come. Changes of the state itself are told by onDidChange. */
  onProgress(listener: (progress: Progress) => void): { dispose(): void } {
    this.progressListeners.add(listener);
    return { dispose: () => this.progressListeners.delete(listener) };
  }

  private progress(): Progress | null {
    if (!this.running) {
      return null;
    }
    const { since, ...rest } = this.running;
    return { ...rest, elapsed: Date.now() - since };
  }

  /** Resolves when nothing is being built and no change is waiting. */
  async settled(): Promise<Snapshot> {
    for (;;) {
      const before = this.idle;
      await before;
      if (this.debounceTimer) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      } else if (before === this.idle) {
        return this.snapshot();
      }
    }
  }

  /** The file a mesh is kept in, or null when the name is not a mesh of this session. */
  meshFile(hash: string): string | null {
    return /^[0-9a-f]{40}$/.test(hash) ? path.join(this.meshDir, `${hash}.stl`) : null;
  }

  /** The triangles under a mark, for the mesh the caller has on screen. */
  markTriangles(part: string, hash: string, n: number): Uint32Array | null {
    const face = this.faces.get(`${part}\n${n}`);
    return face && face.hash === hash ? face.triangles : null;
  }

  // ---- commands ------------------------------------------------------------

  /** Shows a file. With `pin`, the preview stays on it whatever else is saved. */
  show(file: string, pin = false): Promise<void> {
    this.abort?.abort(); // whatever is being built is no longer wanted
    return this.run(async () => {
      const full = path.resolve(file);
      this.pinned = pin ? full : null;
      this.current = full;
      this.source.watchAround(full);
      this.files = await this.source.list();
      await this.build();
    });
  }

  /** Lets go of a pinned file: the preview follows saved files again (if following is on). */
  unpin(): Promise<void> {
    return this.run(async () => {
      if (!this.pinned) {
        return;
      }
      this.pinned = null;
      await this.refresh(null);
    });
  }

  setFollow(follow: boolean): void {
    if (this.follow === follow) {
      return;
    }
    this.follow = follow;
    this.broadcast();
  }

  /** Looks at the files again and builds the model on screen. */
  reload(): Promise<void> {
    return this.run(() => this.refresh(null));
  }

  /** Renders the whole model on screen into one 3MF file. */
  async exportModel(outFile: string): Promise<void> {
    if (!this.good) {
      throw new Error('No model has been built yet.');
    }
    await exportWhole(this.engine, this.good.path, outFile);
  }

  /** Puts a mark on the face that contains the given triangle of a part's mesh. */
  addMark(part: string, hash: string, triangle: number, point: Vec3): Promise<void> {
    return this.run(async () => {
      const model = this.good;
      const info = model?.parts.find((candidate) => candidate.name === part);
      if (!model || !info || info.hash !== hash) {
        return; // the click was on a mesh that has been replaced since
      }
      const topology = await this.topology(hash);
      if (!Number.isInteger(triangle) || triangle < 0 || triangle >= topology.count) {
        return;
      }
      await this.markStore.add(model.path, part, point, triangleNormal(topology, triangle));
      await this.resolveMarks();
      this.broadcast();
    });
  }

  /** Reads the marks again: another view of the same model has changed them. */
  refreshMarks(): Promise<void> {
    return this.run(async () => {
      if (!this.good) {
        return;
      }
      await this.resolveMarks();
      this.broadcast();
    });
  }

  removeMark(part: string, n: number): Promise<void> {
    return this.run(async () => {
      if (!this.good) {
        return;
      }
      await this.markStore.remove(this.good.path, part, n);
      await this.resolveMarks();
      this.broadcast();
    });
  }

  async dispose(): Promise<void> {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.source.dispose();
    this.abort?.abort();
    this.listeners.clear();
    this.progressListeners.clear();
    await this.idle.catch(() => undefined);
    await this.ids.flush();
    await this.markStore.flush();
    await this.times?.flush();
    await rm(this.meshDir, { recursive: true, force: true });
  }

  // ---- inner workings ------------------------------------------------------

  /** Steps run one after another, so that two commands never build at once. */
  private run(step: () => Promise<void>): Promise<void> {
    const next = this.idle.then(async () => {
      if (!this.closed) {
        await step();
      }
    });
    this.idle = next.catch((err: Error) => this.log(`failed: ${err.message}`));
    return next;
  }

  private broadcast(): void {
    this.version += 1;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private fileChanged(file: string): void {
    if (this.closed) {
      return;
    }
    // Prefer a .scad change over anything else that arrives in the same burst.
    if (!this.pendingChange || file.toLowerCase().endsWith('.scad')) {
      this.pendingChange = file;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const changed = this.pendingChange;
      this.pendingChange = null;
      this.abort?.abort(); // a newer save replaces the build that is under way
      void this.run(() => this.refresh(changed)).catch(() => undefined);
    }, DEBOUNCE_MS);
  }

  private async mentions(file: string | null, changed: string): Promise<boolean> {
    if (!file) {
      return false;
    }
    const text = await readFile(file, 'utf8').catch(() => '');
    return text.includes(path.basename(changed));
  }

  private async refresh(changed: string | null): Promise<void> {
    this.files = await this.source.list();
    if (this.pinned) {
      this.current = (await exists(this.pinned)) ? this.pinned : null;
    } else if (this.current && !(await exists(this.current))) {
      this.current = null;
    }
    const isScad = changed?.toLowerCase().endsWith('.scad') ?? false;
    // A file that the current model includes or imports (a library, an STL,
    // an SVG) is not a model of its own: rebuild the current model instead.
    if (changed && changed !== this.current && !(await this.mentions(this.current, changed))) {
      if (!this.pinned && isScad && this.follow && (await exists(changed))) {
        this.current = changed;
      } else if (this.current && !this.unfinished) {
        this.broadcast(); // unrelated file; only the file list may have changed
        return;
      }
    }
    if (!this.current && !this.pinned && this.files.length) {
      this.current = this.files[0].path;
    }
    this.source.watchAround(this.current);
    await this.build();
  }

  private async build(): Promise<void> {
    this.seq += 1;
    const abort = new AbortController();
    this.abort = abort;
    const file = this.current;
    if (!file) {
      this.unfinished = false;
      this.status = 'idle';
      this.error = null;
      this.broadcast();
      return;
    }
    this.unfinished = true;
    const expected = (await this.times?.get(file)) ?? null;
    if (this.closed || abort.signal.aborted) {
      return;
    }
    const running = { done: 0, total: 0, at: 0, expected, since: Date.now() };
    this.running = running;
    this.status = 'building';
    this.broadcast();
    let result: BuildResult;
    try {
      result = await buildModel(this.engine, file, this.meshDir, {
        signal: abort.signal,
        seq: this.seq,
        onProgress: (done, total) => {
          if (this.closed || abort.signal.aborted || this.running !== running) {
            return;
          }
          Object.assign(running, { done, total, at: Date.now() - running.since });
          const progress = this.progress();
          for (const listener of progress ? this.progressListeners : []) {
            listener(progress as Progress);
          }
        },
      });
    } catch (err) {
      if (this.closed || abort.signal.aborted) {
        return; // interrupted: the step that interrupted it builds again
      }
      result = { ok: false, error: (err as Error).message || String(err), messages: [], ms: 0 };
    }
    if (this.closed || abort.signal.aborted) {
      return;
    }
    this.unfinished = false;
    this.running = null;
    this.lastMs = result.ms;
    this.messages = result.messages;
    this.updatedAt = new Date().toISOString();
    const label = this.source.label(file);
    if (result.ok) {
      this.status = 'ok';
      this.error = null;
      void this.times?.set(file, result.ms).catch(() => undefined);
      this.notes = result.notes;
      this.stray = result.stray;
      const ids = await this.ids.assign(
        file,
        result.parts.map((part) => part.name),
      );
      this.good = { file: label, path: file, parts: result.parts.map((part, index) => ({ id: ids[index], ...part })) };
      await this.resolveMarks();
      void this.collectGarbage();
      this.log(`built ${label}: ${result.parts.length} part(s) in ${result.ms} ms`);
    } else {
      this.status = 'error';
      this.error = result.error;
      this.log(`error in ${label}: ${result.error.split('\n')[0]}`);
    }
    this.broadcast();
  }

  private async collectGarbage(): Promise<void> {
    const keep = new Set((this.good?.parts ?? []).map((part) => `${part.hash}.stl`));
    const entries = await readdir(this.meshDir).catch(() => [] as string[]);
    for (const name of entries) {
      if (name.endsWith('.stl') && !keep.has(name)) {
        void rm(path.join(this.meshDir, name), { force: true });
      }
    }
    for (const hash of this.topologies.keys()) {
      if (!keep.has(`${hash}.stl`)) {
        this.topologies.delete(hash);
      }
    }
  }

  private async topology(hash: string): Promise<Topology> {
    let topology = this.topologies.get(hash);
    if (!topology) {
      topology = buildTopology(parseStl(await readFile(path.join(this.meshDir, `${hash}.stl`))));
      this.topologies.set(hash, topology);
    }
    return topology;
  }

  /** Works out which face is under each mark of the model on screen. */
  private async resolveMarks(): Promise<void> {
    this.faces.clear();
    const model = this.good;
    if (!model) {
      this.marks = [];
      return;
    }
    const stored = await this.markStore.list(model.path);
    const marks: MarkInfo[] = [];
    for (const part of model.parts) {
      for (const mark of stored) {
        if (mark.part !== part.name) {
          continue;
        }
        const info: MarkInfo = {
          id: markId(part.id, mark.n),
          part: part.name,
          partId: part.id,
          n: mark.n,
          point: mark.point,
          face: null,
        };
        try {
          const topology = await this.topology(part.hash);
          const hit = nearestTriangle(topology, mark.point, mark.normal);
          if (hit && hit.distance <= MARK_TOLERANCE) {
            const triangles = faceAt(topology, hit.triangle);
            info.face = describeFace(topology, triangles);
            this.faces.set(`${part.name}\n${mark.n}`, { hash: part.hash, triangles });
          }
        } catch (err) {
          this.log(`mark ${info.id} could not be placed (${(err as Error).message})`);
        }
        marks.push(info);
      }
    }
    this.marks = marks;
  }
}
