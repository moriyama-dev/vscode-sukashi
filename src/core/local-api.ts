// A small HTTP endpoint on this computer only, for tools that edit the model
// (an AI coding agent, a script): they read whether the last save built and
// which part or face an ID stands for, and they can ask for a file to be shown.
// It is off unless the user turns it on.
//
//   GET  /api/ping    who is listening
//   GET  /api/state   the same state the preview shows, as JSON
//   GET  /api/parts   the file on screen, then one "ID<TAB>name" line per part
//                     and one "ID<TAB>name<TAB>description" line per mark
//   POST /api/open    {"path": "..."}: a file is shown and held; a folder lets go of the held file.
//                     Needs the header "X-Sukashi: 1". Answers when the model has been built.

import { stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { describeMark, type Snapshot } from '../shared/protocol';
import type { Log } from './state-file';

export const APP_NAME = 'sukashi';

export interface LocalApiTarget {
  snapshot(): Snapshot | null;
  /** Shows one file and holds the preview on it. */
  openFile(file: string): Promise<void>;
  /** Goes back to following saved files. */
  follow(): Promise<void>;
}

export interface LocalApi {
  port: number;
  close(): Promise<void>;
}

/** What is reported while nothing has been opened yet. */
export const IDLE: Snapshot = {
  version: 0,
  file: null,
  path: null,
  files: [],
  follow: true,
  pinned: false,
  status: 'idle',
  progress: null,
  error: null,
  messages: [],
  notes: [],
  stray: false,
  ms: 0,
  updatedAt: null,
  model: null,
  marks: [],
  engine: { kind: 'wasm', version: '' },
};

export function partsListing(snapshot: Snapshot | null): string {
  const model = snapshot?.model;
  if (!model) {
    return '\n';
  }
  const lines = [model.file];
  for (const part of model.parts) {
    lines.push(`${part.id}\t${part.name}`);
    for (const mark of snapshot.marks) {
      if (mark.part === part.name) {
        lines.push(`${mark.id}\t${part.name}\t${describeMark(mark)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      if (text.length > 64 * 1024) {
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(text ? (JSON.parse(text) as unknown) : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

function isLocalHost(host: string | undefined): boolean {
  const name = (host ?? '').replace(/:\d+$/, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

/** Answers one request. Returns false for a path that is not part of the API. */
export async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: LocalApiTarget,
  version: string,
): Promise<boolean> {
  const route = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (!route.startsWith('/api/')) {
    return false;
  }
  const send = (code: number, type: string, body: string): true => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  };
  const json = (code: number, value: unknown): true =>
    send(code, 'application/json; charset=utf-8', JSON.stringify(value));

  // Only requests addressed to this computer by its own name are answered. A web page that
  // points its own domain at 127.0.0.1 (DNS rebinding) arrives with that domain as the host.
  if (!isLocalHost(req.headers.host)) {
    return send(403, 'text/plain; charset=utf-8', 'Forbidden');
  }

  if (req.method === 'POST') {
    // A custom header keeps web pages from driving the preview: a page cannot send it across origins.
    if (req.headers['x-sukashi'] !== '1') {
      return send(403, 'text/plain; charset=utf-8', 'Forbidden');
    }
    if (route !== '/api/open') {
      return send(404, 'text/plain; charset=utf-8', 'Not found');
    }
    try {
      const body = await readBody(req);
      const wanted = typeof body === 'object' && body !== null ? (body as { path?: unknown }).path : undefined;
      if (typeof wanted !== 'string' || !wanted) {
        throw new Error('"path" is missing');
      }
      const full = path.resolve(wanted);
      const info = await stat(full); // throws when the path does not exist
      if (info.isDirectory()) {
        await target.follow();
      } else {
        await target.openFile(full);
      }
      const now = target.snapshot();
      return json(200, {
        ok: true,
        file: now?.file ?? null,
        path: now?.path ?? null,
        status: now?.status ?? 'idle',
        error: now?.error ?? null,
      });
    } catch (err) {
      return json(400, { ok: false, error: (err as Error).message || String(err) });
    }
  }
  if (req.method !== 'GET') {
    return send(405, 'text/plain; charset=utf-8', 'Method not allowed');
  }
  if (route === '/api/ping') {
    return json(200, { app: APP_NAME, version, pid: process.pid });
  }
  if (route === '/api/state') {
    return json(200, target.snapshot() ?? IDLE);
  }
  if (route === '/api/parts') {
    return send(200, 'text/plain; charset=utf-8', partsListing(target.snapshot()));
  }
  return send(404, 'text/plain; charset=utf-8', 'Not found');
}

/** Listens on 127.0.0.1. Rejects when the port is taken. */
export async function startLocalApi(options: {
  port: number;
  target: LocalApiTarget;
  version: string;
  log?: Log;
}): Promise<LocalApi> {
  const log = options.log ?? (() => {});
  const server = http.createServer((req, res) => {
    handleApiRequest(req, res, options.target, options.version)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
        }
      })
      .catch((err: Error) => {
        log(`request failed: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Asks whoever listens on the port whether it is this program. */
export async function isSukashiListening(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(800) });
    const info = (await res.json()) as { app?: unknown };
    return info.app === APP_NAME;
  } catch {
    return false;
  }
}
