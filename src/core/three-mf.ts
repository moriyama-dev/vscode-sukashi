// Writes a plate as a 3MF file: every piece an object of its own, with its
// name, standing where it was placed. Only the standard part of the format is
// used, so any slicer can read it.

import { crc32, deflateRawSync } from 'node:zlib';

import { weld } from './faces';
import { type Turn, turnPoint } from './pieces';

export interface PlacedMesh {
  name: string;
  /** Nine numbers per triangle, as the part was modelled. */
  positions: Float32Array;
  turn: Turn;
  /** Where the middle of the piece goes on the bed. */
  at: [number, number];
}

/** The names of the characters, not their numbers: the 3MF library that OpenSCAD uses refuses `&#60;`. */
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escape(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- characters that XML cannot carry at all
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
      .replace(/[&<>"]/g, (char) => ENTITIES[char])
  );
}

const number = (value: number): string => String(Math.round(value * 1e5) / 1e5 || 0);

function objectXml(id: number, { name, positions, turn, at }: PlacedMesh): { object: string; item: string } {
  const { vertex, total } = weld(positions);
  const points: [number, number, number][] = new Array<[number, number, number]>(total);
  vertex.forEach((v, corner) => {
    points[v] ??= turnPoint(turn, positions[corner * 3], positions[corner * 3 + 1], positions[corner * 3 + 2]);
  });
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const point of points) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], point[k]);
      max[k] = Math.max(max[k], point[k]);
    }
  }
  const middle = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
  // Every object stands on 0 exactly: Bambu Studio joins objects that stand at different heights into one.
  const vertices = points.map(
    ([x, y, z]) => `<vertex x="${number(x - middle[0])}" y="${number(y - middle[1])}" z="${number(z - min[2])}"/>`,
  );
  const triangles: string[] = [];
  for (let i = 0; i < vertex.length; i += 3) {
    const [a, b, c] = [vertex[i], vertex[i + 1], vertex[i + 2]];
    if (a !== b && b !== c && a !== c) {
      triangles.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
    }
  }
  return {
    object: `<object id="${id}" name="${escape(name)}" type="model"><mesh><vertices>${vertices.join('')}</vertices><triangles>${triangles.join('')}</triangles></mesh></object>`,
    item: `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${number(at[0])} ${number(at[1])} 0"/>`,
  };
}

/** A zip file with the given texts in it. */
function zip(files: [name: string, text: string][]): Buffer {
  const body: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data, { level: 6 });
    const title = Buffer.from(name, 'utf8');
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // needs version 2.0
    common.writeUInt16LE(0x0800, 2); // names are UTF-8
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0, 6); // no time
    common.writeUInt16LE(0x21, 8); // 1980-01-01, the earliest date there is
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(title.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, title, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    index.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, title]));
    body.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}

export function write3mf(meshes: PlacedMesh[]): Buffer {
  const parts = meshes.map((mesh, i) => objectXml(i + 1, mesh));
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
  return zip([
    [
      '[Content_Types].xml',
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n`,
    ],
    [
      '_rels/.rels',
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n`,
    ],
    [
      '3D/3dmodel.model',
      `${head}<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n<resources>\n${parts.map((part) => part.object).join('\n')}\n</resources>\n<build>\n${parts.map((part) => part.item).join('\n')}\n</build>\n</model>\n`,
    ],
  ]);
}
