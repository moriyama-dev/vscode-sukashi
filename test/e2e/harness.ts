// Runs the preview page in a plain browser, for the end-to-end test.
//
// Inside the editor the page talks to the extension through the webview's
// message channel. Here a small web server stands in for the editor: messages
// to the page travel over one long-lived response (server-sent events) and
// messages from the page arrive as POSTs. Everything behind that is the real
// thing: the same session, the same bridge, the same page and script.

import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { Bridge } from '../../src/core/bridge';
import { resolveEngine } from '../../src/core/engine';
import { FolderSource } from '../../src/core/folder-source';
import { openIdStore } from '../../src/core/ids';
import { handleApiRequest } from '../../src/core/local-api';
import { openMarkStore } from '../../src/core/marks';
import { openTimeStore } from '../../src/core/times';
import { openPrintLists } from '../../src/core/print-list';
import { renderPage, viewerStrings } from '../../src/core/page';
import { Session } from '../../src/core/session';
import { parsePrintSettings } from '../../src/shared/printers';
import { DEFAULT_UI, type HostMessage, type SavedView, type UiPrefs } from '../../src/shared/protocol';

export interface HarnessOptions {
  /** The folder with the models. */
  root: string;
  stateDir: string;
  /** Where "saved" files go: the harness answers every save dialog with a file in here. */
  saveDir: string;
  /** The repository: dist/, engine/ and l10n/ are read from it. */
  repo: string;
  port?: number;
}

export interface Harness {
  port: number;
  session: Session;
  /** The text of the last copy. */
  copied(): string | null;
  /** The files written through a save dialog, in order. */
  saved(): string[];
  /** The files of each hand-over to Bambu Studio, oldest first. */
  handed(): string[][];
  /** Where the window button asked to be moved, in order. */
  moves(): string[];
  close(): Promise<void>;
}

// What the page gets instead of the editor's acquireVsCodeApi().
const SHIM = `<script>
window.acquireVsCodeApi = () => {
  const decode = (value) => {
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        const item = value[key];
        if (item && typeof item === 'object' && typeof item.__bytes === 'string') {
          const bytes = Uint8Array.from(atob(item.__bytes), (char) => char.charCodeAt(0));
          value[key] = item.kind === 'u32' ? new Uint32Array(bytes.buffer) : bytes;
        }
      }
    }
    return value;
  };
  // Each page has its own line to the host, like each webview has in the editor.
  const id = Math.random().toString(36).slice(2);
  const events = new EventSource('/events?id=' + id);
  const open = new Promise((resolve) => events.addEventListener('open', resolve, { once: true }));
  events.onmessage = (event) => window.dispatchEvent(new MessageEvent('message', { data: decode(JSON.parse(event.data)) }));
  let queue = open;
  return {
    postMessage(message) {
      queue = queue.then(() => fetch('/message?id=' + id, { method: 'POST', body: JSON.stringify(message) })).catch(() => {});
    },
    getState: () => JSON.parse(sessionStorage.getItem('state') || 'null'),
    setState: (state) => sessionStorage.setItem('state', JSON.stringify(state)),
  };
};
</script>
`;

function encode(message: HostMessage): string {
  return JSON.stringify(message, (_key, value: unknown) => {
    if (value instanceof Uint8Array || value instanceof Uint32Array) {
      return {
        __bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
        kind: value instanceof Uint32Array ? 'u32' : 'u8',
      };
    }
    return value;
  });
}

async function readText(req: http.IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) {
    text += (chunk as Buffer).toString();
  }
  return text;
}

export async function startHarness(options: HarnessOptions): Promise<Harness> {
  const engine = await resolveEngine({ bundledPath: path.join(options.repo, 'engine', 'openscad.cjs') });
  const session = await Session.create({
    engine,
    ids: await openIdStore(options.stateDir),
    marks: openMarkStore(options.stateDir),
    times: openTimeStore(options.stateDir),
    source: new FolderSource(options.root),
    follow: true,
  });
  void session.reload();

  const bundles = new Map<string, Record<string, string>>();
  for (const lang of ['ja']) {
    const file = path.join(options.repo, 'l10n', `bundle.l10n.${lang}.json`);
    bundles.set(lang, JSON.parse(await readFile(file, 'utf8')) as Record<string, string>);
  }

  const views = new Map<string, SavedView>();
  let ui: UiPrefs = { ...DEFAULT_UI };
  let copied: string | null = null;
  const saved: string[] = [];
  const handed: string[][] = [];
  const moves: string[] = [];
  const prints = openPrintLists(path.join(options.stateDir, 'print-lists'));
  let printSettings = parsePrintSettings(null);
  const bridges = new Map<string, Bridge>();

  const connect = (res: http.ServerResponse): Bridge =>
    new Bridge(
      session,
      (message) => {
        if (!res.writableEnded) {
          res.write(`data: ${encode(message)}\n\n`);
        }
      },
      {
        copy: (text) => {
          copied = text;
          return Promise.resolve(true);
        },
        saveFile: async (suggested, write) => {
          if (suggested.name === 'cancel-me') {
            return null;
          }
          await mkdir(options.saveDir, { recursive: true });
          const target = path.join(options.saveDir, `${suggested.name}.${suggested.ext}`);
          await write(target);
          saved.push(target);
          return target;
        },
        openInBambuStudio: async (model, parts) => {
          const folder = path.join(options.saveDir, `handed-${model}`);
          await rm(folder, { recursive: true, force: true });
          await mkdir(folder, { recursive: true });
          const targets = parts.map((part) => path.join(folder, `${part.name}.stl`));
          await Promise.all(parts.map((part, index) => copyFile(part.mesh, targets[index])));
          handed.push(targets);
          return targets;
        },
        openPlate: async (model, name, data) => {
          const folder = path.join(options.saveDir, `plates-${model}`);
          await mkdir(folder, { recursive: true });
          const target = path.join(folder, `${name}.3mf`);
          await writeFile(target, data);
          handed.push([target]);
          return target;
        },
        prints,
        printSettings: () => printSettings,
        savePrintSettings: (settings) => {
          printSettings = settings;
          return Promise.resolve();
        },
        loadView: (modelPath) => views.get(modelPath) ?? null,
        saveView: (modelPath, view) => void views.set(modelPath, view),
        saveUi: (prefs) => {
          ui = prefs;
        },
        setFollow: (follow) => session.setFollow(follow),
        // The editor would move the page and tell it where it is now.
        move: (to) => {
          moves.push(to);
          res.write(`data: ${encode({ type: 'floating', floating: to === 'newWindow' })}\n\n`);
        },
      },
    );

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname;
      if (route === '/') {
        const lang = url.searchParams.get('lang') ?? 'ja';
        const bundle = bundles.get(lang);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          renderPage({
            scriptSrc: '/viewer.js',
            styleSrc: '/viewer.css',
            boot: {
              strings: viewerStrings((english) => bundle?.[english] ?? english),
              ui,
              fixed: url.searchParams.get('fixed') === '1',
              print: printSettings,
            },
            lang,
            before: SHIM,
          }),
        );
      } else if (route === '/viewer.js' || route === '/viewer.css') {
        const type = route.endsWith('.js') ? 'text/javascript' : 'text/css';
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
        res.end(await readFile(path.join(options.repo, 'dist', route.slice(1))));
      } else if (route === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': connected\n\n');
        const id = url.searchParams.get('id') ?? '';
        const bridge = connect(res);
        bridges.get(id)?.dispose();
        bridges.set(id, bridge);
        req.on('close', () => {
          bridge.dispose();
          if (bridges.get(id) === bridge) {
            bridges.delete(id);
          }
        });
      } else if (route === '/message' && req.method === 'POST') {
        const message = JSON.parse(await readText(req)) as unknown;
        await bridges.get(url.searchParams.get('id') ?? '')?.handle(message);
        res.writeHead(204);
        res.end();
      } else if (
        !(await handleApiRequest(
          req,
          res,
          {
            snapshot: () => session.snapshot(),
            openFile: async (file) => {
              await session.show(file, true);
              await session.settled();
            },
            follow: async () => {
              await session.unpin();
              await session.settled();
            },
          },
          'test',
        ))
      ) {
        res.writeHead(404);
        res.end();
      }
    })().catch((err: Error) => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end(String(err.stack ?? err));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    session,
    copied: () => copied,
    saved: () => [...saved],
    handed: () => handed.map((files) => [...files]),
    moves: () => [...moves],
    close: async () => {
      for (const bridge of bridges.values()) {
        bridge.dispose();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await session.dispose();
    },
  };
}
