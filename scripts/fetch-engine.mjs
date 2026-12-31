// Downloads the official OpenSCAD WebAssembly build (Node flavour) into
// engine/openscad.cjs. The version and checksum are pinned; change both
// together when moving to a newer OpenSCAD.

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const TAG = 'openscad-2026.11-RC1';
const ASSET = 'OpenSCAD-2026.11-RC1-WebAssembly-node.zip';
const SHA256 = '267d11542de731ff664123a7fec4d27d0159d54bd50ad74ba8e47b64ff2d7487';
const URL = `https://github.com/openscad/openscad/releases/download/${TAG}/${ASSET}`;

const here = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.join(here, '..', 'engine');

// Minimal zip reader: finds one entry through the central directory.
function extractEntry(zip, wantedName) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) {
    end -= 1;
  }
  if (end < 0) {
    throw new Error('Not a zip file');
  }
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Broken zip directory');
    }
    const method = zip.readUInt16LE(offset + 10);
    const packedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === wantedName) {
      const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const packed = zip.subarray(dataStart, dataStart + packedSize);
      if (method === 0) {
        return packed;
      }
      if (method === 8) {
        return inflateRawSync(packed);
      }
      throw new Error(`Unsupported zip compression method ${method}`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`${wantedName} is not in the archive`);
}

console.log(`Downloading ${ASSET} ...`);
const res = await fetch(URL);
if (!res.ok) {
  throw new Error(`Download failed: HTTP ${res.status}`);
}
const zip = Buffer.from(await res.arrayBuffer());
const digest = createHash('sha256').update(zip).digest('hex');
if (digest !== SHA256) {
  throw new Error(`Checksum mismatch: got ${digest}`);
}

await mkdir(engineDir, { recursive: true });
const target = path.join(engineDir, 'openscad.cjs');
await writeFile(target, extractEntry(zip, 'openscad.js'));
console.log(`Wrote ${target}`);
