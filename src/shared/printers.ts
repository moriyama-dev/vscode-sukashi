// The printers somebody can choose, and the room each one has.
//
// The numbers are those of the printer profiles that come with Bambu Studio 2.9.2
// (printable_area, printable_height, bed_exclude_area, extruder_printable_area).
// Any other printer is entered by its size.

/** A rectangle on the bed, in mm from its front left corner. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** What one nozzle can reach. */
export interface Reach extends Rect {
  height: number;
}

export interface Printer {
  id: string;
  name: string;
  width: number;
  depth: number;
  /** One entry per nozzle. */
  nozzles: Reach[];
  /** Places on the bed that must stay empty. */
  excluded: Rect[];
}

/** The size of a printer that is not in the list, in mm. */
export interface PrinterSize {
  width: number;
  depth: number;
  height: number;
}

/** How parts are made ready for printing. Remembered for the user. */
export interface PrintSettings {
  /** The ID of a printer, 'custom', or '' while none has been chosen. */
  printer: string;
  /** Used when the printer is 'custom'. */
  size: PrinterSize;
  /** Turn each part so that it lies on a flat side and needs little support. */
  layFlat: boolean;
  /** Shapes of one part that do not touch are placed separately. */
  split: boolean;
}

export const CUSTOM = 'custom';
export const DEFAULT_SIZE: PrinterSize = { width: 220, depth: 220, height: 250 };
const MIN_SIZE = 20;
const MAX_SIZE = 3000;

function printer(
  id: string,
  name: string,
  [width, depth, height]: [number, number, number],
  more: { nozzles?: [x0: number, x1: number, height: number][]; excluded?: Rect[] } = {},
): Printer {
  const nozzles = more.nozzles ?? [[0, width, height]];
  return {
    id,
    name,
    width,
    depth,
    nozzles: nozzles.map(([x0, x1, top]) => ({ x0, y0: 0, x1, y1: depth, height: top })),
    excluded: more.excluded ?? [],
  };
}

/** The corner where the X1 and P1 series cut and wipe the filament. */
const CUTTER: Rect[] = [{ x0: 0, y0: 0, x1: 18, y1: 28 }];

export const PRINTERS: readonly Printer[] = [
  printer('a1', 'Bambu Lab A1', [256, 256, 256]),
  printer('a1-mini', 'Bambu Lab A1 mini', [180, 180, 180]),
  printer('a2l', 'Bambu Lab A2L', [330, 320, 325]),
  printer('p1p', 'Bambu Lab P1P', [256, 256, 250], { excluded: CUTTER }),
  printer('p1s', 'Bambu Lab P1S', [256, 256, 250], { excluded: CUTTER }),
  printer('p2s', 'Bambu Lab P2S', [256, 256, 256]),
  printer('p3c', 'Bambu Lab P3C', [256, 256, 260]),
  printer('x1', 'Bambu Lab X1', [256, 256, 250], { excluded: CUTTER }),
  printer('x1-carbon', 'Bambu Lab X1 Carbon', [256, 256, 250], { excluded: CUTTER }),
  printer('x1e', 'Bambu Lab X1E', [256, 256, 250], { excluded: CUTTER }),
  printer('x2d', 'Bambu Lab X2D', [256, 256, 261], {
    nozzles: [
      [0, 256, 261],
      [20.5, 256, 256],
    ],
  }),
  printer('h2s', 'Bambu Lab H2S', [340, 320, 340]),
  printer('h2d', 'Bambu Lab H2D', [350, 320, 325], {
    nozzles: [
      [0, 325, 320],
      [25, 350, 325],
    ],
  }),
  printer('h2d-pro', 'Bambu Lab H2D Pro', [350, 320, 325], {
    nozzles: [
      [0, 325, 320],
      [25, 350, 325],
    ],
  }),
  printer('h2c', 'Bambu Lab H2C', [330, 320, 325], {
    nozzles: [
      [0, 325, 320],
      [25, 330, 325],
    ],
  }),
  printer('h3c', 'Bambu Lab H3C', [330, 320, 325]),
];

/** The room there is to place parts in. */
export interface Bed {
  name: string;
  width: number;
  depth: number;
  nozzles: Reach[];
  excluded: Rect[];
  /**
   * The largest block that one nozzle reaches when it stands in the middle of the bed,
   * which is where Bambu Studio puts whatever it is handed.
   */
  middle: PrinterSize;
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_SIZE && value <= MAX_SIZE;
}

/** Settings from outside (a settings file, the page), with anything unusable replaced. */
export function parsePrintSettings(value: unknown): PrintSettings {
  const from = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const size = (typeof from.size === 'object' && from.size !== null ? from.size : {}) as Record<string, unknown>;
  const id = from.printer;
  return {
    printer: typeof id === 'string' && (id === CUSTOM || PRINTERS.some((known) => known.id === id)) ? id : '',
    size: {
      width: isSize(size.width) ? size.width : DEFAULT_SIZE.width,
      depth: isSize(size.depth) ? size.depth : DEFAULT_SIZE.depth,
      height: isSize(size.height) ? size.height : DEFAULT_SIZE.height,
    },
    layFlat: from.layFlat !== false,
    split: from.split !== false,
  };
}

/** The bed of the chosen printer, or null while none has been chosen. */
export function bedOf(settings: PrintSettings): Bed | null {
  const { width, depth, height } = settings.size;
  const chosen =
    settings.printer === CUSTOM
      ? printer(CUSTOM, '', [width, depth, height])
      : PRINTERS.find((known) => known.id === settings.printer);
  if (!chosen) {
    return null;
  }
  const centreX = chosen.width / 2;
  const centreY = chosen.depth / 2;
  const blocks = chosen.nozzles.map((reach) => ({
    width: 2 * Math.min(centreX - reach.x0, reach.x1 - centreX),
    depth: 2 * Math.min(centreY - reach.y0, reach.y1 - centreY),
    height: reach.height,
  }));
  const volume = (block: PrinterSize): number => block.width * block.depth * block.height;
  return {
    name: chosen.name,
    width: chosen.width,
    depth: chosen.depth,
    nozzles: chosen.nozzles,
    excluded: chosen.excluded,
    middle: blocks.reduce((best, block) => (volume(block) > volume(best) ? block : best)),
  };
}
