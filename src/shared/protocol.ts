// What the extension and the page inside the preview say to each other.
// Nothing here may depend on Node or on the DOM: both sides import it.

import type { PrintSettings, PrinterSize } from './printers';

export type Vec3 = [number, number, number];

export interface PartInfo {
  /** Short ID that stays with the part's name: P1, P2, ... */
  id: string;
  name: string;
  /** The colour as written in the model ("SteelBlue", "[0, 0.5, 1]", "#aabbcc"), or "". */
  color: string;
  /** SHA-1 of the part's mesh. The mesh is asked for by this name. */
  hash: string;
  triangles: number;
}

/** A part() that produced nothing to show. */
export interface Note {
  part: string;
  kind: 'empty' | 'flat';
}

/** One face of a part: a flat area, or a surface that curves smoothly. All lengths in mm. */
export interface FaceInfo {
  kind: 'flat' | 'curved';
  area: number;
  center: Vec3;
  min: Vec3;
  max: Vec3;
  /** Unit vector pointing away from the solid (the average one for a curved surface). */
  normal: Vec3;
  triangles: number;
}

/** A face that somebody pointed at, so that it can be named: P9-1, P9-2, ... */
export interface MarkInfo {
  id: string;
  part: string;
  partId: string;
  n: number;
  /** Where the face was clicked. */
  point: Vec3;
  /** The face under the mark, or null when the model changed and nothing is there any more. */
  face: FaceInfo | null;
}

export interface FileEntry {
  /** Absolute path. */
  path: string;
  /** What is shown to people: the path inside the opened folder. */
  label: string;
}

export interface ModelInfo {
  file: string;
  path: string;
  parts: PartInfo[];
}

/** How far the build that is running has come. */
export interface Progress {
  /** Parts that are finished, and parts there are. Both 0 until the names of the parts are known. */
  done: number;
  total: number;
  /** How long the build had been running when `done` last changed, in ms. */
  at: number;
  /** How long it has been running now, in ms. */
  elapsed: number;
  /** How long the last build of this model took, in ms, or null when it is not known. */
  expected: number | null;
}

export interface Snapshot {
  version: number;
  /** Label of the file on screen, or null. */
  file: string | null;
  /** Its absolute path, for copying into a terminal or a chat. */
  path: string | null;
  files: FileEntry[];
  /** True while the preview switches to whichever .scad file was saved last. */
  follow: boolean;
  /** True while the preview is held on one file. */
  pinned: boolean;
  status: 'idle' | 'building' | 'ok' | 'error';
  /** Only while building. */
  progress: Progress | null;
  error: string | null;
  messages: string[];
  notes: Note[];
  /** True when the model has geometry outside every part(). */
  stray: boolean;
  ms: number;
  updatedAt: string | null;
  /** The last model that built. It stays on screen while a newer save has an error. */
  model: ModelInfo | null;
  marks: MarkInfo[];
  engine: { kind: 'wasm' | 'native'; version: string };
}

export type CutAxis = 'x' | 'y' | 'z';

/** A piece on a plate of the print list. */
export interface PrintPiece {
  /** The part it is, or belongs to. */
  part: string;
  /** What it is called in the slicer: the part's name, with a number when the part falls into several pieces. */
  name: string;
  size: PrinterSize;
  /** The hull around it on the bed seen from above, in mm from the front left corner. */
  outline: [x: number, y: number][];
  /** What it covers on the bed, as loops of points. A loop inside another one is a hole. */
  shape: [x: number, y: number][][];
}

/** One plate: what is printed in one go. */
export interface PrintJob {
  id: string;
  pieces: PrintPiece[];
  height: number;
  /** True when the piece has to be moved by hand in the slicer, because it does not fit in the middle of the bed. */
  nudge: boolean;
  /** When it was last handed to Bambu Studio, or null. */
  sentAt: string | null;
}

/** The parts that were set aside for printing, in jobs that fit the printer. */
export interface PrintList {
  /** What was on screen when the list was made. */
  parts: { name: string; hash: string }[];
  jobs: PrintJob[];
  tooBig: { name: string; size: PrinterSize }[];
}

/** How one model is being looked at. Remembered per file. */
export interface SavedView {
  hidden: string[];
  glass: string[];
  xray: boolean;
  cut: { axis: CutAxis | null; t: number; flip: boolean };
}

/** Which hints are on screen. Remembered for the user. */
export interface UiPrefs {
  views: boolean;
  actions: boolean;
  mouse: boolean;
}

export const DEFAULT_UI: UiPrefs = { views: true, actions: true, mouse: true };

/** Handed to the page when it is created. */
export interface Boot {
  strings: Record<string, string>;
  ui: UiPrefs;
  /** True when the page is the viewer of one file: there is nothing to choose or to follow. */
  fixed?: boolean;
  print: PrintSettings;
}

/** Where the window button asks to be moved: a window of the page's own, or back among the other editors. */
export type WindowPlace = 'newWindow' | 'mainWindow';

export type HostMessage =
  | { type: 'state'; state: Snapshot; view: SavedView | null }
  /** A part of the running build is finished. Lighter than a whole state. */
  | { type: 'progress'; progress: Progress }
  | { type: 'mesh'; hash: string; data: Uint8Array | null }
  | { type: 'face'; part: string; hash: string; n: number; triangles: Uint32Array | null }
  | { type: 'copied'; text: string; ok: boolean }
  | { type: 'saved'; what: 'stl' | '3mf'; path: string | null; error: string | null }
  /** `sent` parts went to Bambu Studio and `left` parts of the model stayed behind. */
  | { type: 'opened'; error: string | null; sent?: number; left?: number }
  /** The print list of the model on screen, after anything that may have changed it. */
  | { type: 'print'; settings: PrintSettings; list: PrintList | null; error: string | null }
  | { type: 'floating'; floating: boolean };

export type ViewerMessage =
  | { type: 'ready'; webgl: boolean }
  | { type: 'getMesh'; hash: string }
  | { type: 'getFace'; part: string; hash: string; n: number }
  | { type: 'select'; path: string }
  | { type: 'setFollow'; follow: boolean }
  | { type: 'unpin' }
  | { type: 'saveView'; path: string; view: SavedView }
  | { type: 'saveUi'; ui: UiPrefs }
  | { type: 'copy'; text: string }
  | { type: 'saveStl'; hash: string; name: string }
  | { type: 'export3mf' }
  /** `only` names the parts to hand over: the ones that are shown. Without it, all of them. */
  | { type: 'openInBambuStudio'; only?: string[] }
  /** Show the print list. One is made of the parts in `only` when there is none, or nothing of it was printed yet. */
  | { type: 'openPrint'; only: string[] }
  /** Make the print list again, of the parts in `only`. */
  | { type: 'makePrint'; only: string[] }
  | { type: 'setPrint'; settings: PrintSettings; only: string[] }
  | { type: 'sendJob'; job: string }
  | { type: 'clearPrint' }
  | { type: 'move'; to: WindowPlace }
  | { type: 'addMark'; part: string; hash: string; triangle: number; point: Vec3 }
  | { type: 'removeMark'; part: string; n: number };

export function markId(partId: string, n: number): string {
  return `${partId}-${n}`;
}

/** Two decimals at most, without trailing zeros: 12.5, 40, 0.71. */
export function formatNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export function formatVec(v: Vec3): string {
  return `[${v.map(formatNumber).join(', ')}]`;
}

/** The words that differ between languages in the description of a mark. */
export interface MarkWords {
  /** {0} ID, {1} part name, {2} part ID, {3} normal, {4} centre, {5}-{10} x/y/z from..to, {11} area, {12} clicked point */
  flat: string;
  curved: string;
  /** {0} ID, {1} part name, {2} part ID, {3} clicked point */
  lost: string;
}

export const MARK_WORDS_EN: MarkWords = {
  flat: '{0}: flat face of "{1}" ({2}). Normal {3}. Centre {4} mm. Extent x {5}..{6}, y {7}..{8}, z {9}..{10} mm. Area {11} mm². Marked at {12}.',
  curved:
    '{0}: curved surface of "{1}" ({2}). Average normal {3}. Centre {4} mm. Extent x {5}..{6}, y {7}..{8}, z {9}..{10} mm. Area {11} mm². Marked at {12}.',
  lost: '{0}: a mark on "{1}" ({2}) at {3}. The model changed and there is no face at that point any more.',
};

export function fill(template: string, args: readonly (string | number)[]): string {
  return template.replace(/\{(\d+)\}/g, (whole, index: string) => {
    const value = args[Number(index)];
    return value === undefined ? whole : String(value);
  });
}

/** One self-contained sentence that says which face a mark is on. Written for whoever edits the model. */
export function describeMark(mark: MarkInfo, words: MarkWords = MARK_WORDS_EN): string {
  const face = mark.face;
  if (!face) {
    return fill(words.lost, [mark.id, mark.part, mark.partId, formatVec(mark.point)]);
  }
  return fill(face.kind === 'flat' ? words.flat : words.curved, [
    mark.id,
    mark.part,
    mark.partId,
    formatVec(face.normal),
    formatVec(face.center),
    formatNumber(face.min[0]),
    formatNumber(face.max[0]),
    formatNumber(face.min[1]),
    formatNumber(face.max[1]),
    formatNumber(face.min[2]),
    formatNumber(face.max[2]),
    formatNumber(face.area),
    formatVec(mark.point),
  ]);
}
