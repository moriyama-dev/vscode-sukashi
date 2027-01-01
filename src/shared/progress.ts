// How far a build is, and how long it will still take. Used by the page; kept
// apart from it so that the arithmetic can be tested.

import type { Progress } from './protocol';

export interface Estimate {
  /** 0..1, or null while nothing can be said. */
  fraction: number | null;
  /** Milliseconds, or null while nothing can be said. */
  left: number | null;
  /** True when the build takes longer than it was expected to. */
  late: boolean;
}

/** Never show a full bar before the build is over. */
const ALMOST = 0.97;

/** `elapsed` is the time since the build began, in ms. */
export function estimate(progress: Progress, elapsed: number): Estimate {
  const { done, total, expected } = progress;
  const byParts = total > 0 ? done / total : 0;
  if (expected) {
    // The last build of this model says it best: parts differ a lot in how long they take.
    const late = elapsed >= expected;
    return {
      fraction: Math.min(ALMOST, Math.max(elapsed / expected, late ? 0 : byParts * 0.5)),
      left: late ? null : expected - elapsed,
      late,
    };
  }
  if (total < 2 || done === 0) {
    return { fraction: null, left: null, late: false };
  }
  // A first build: the parts that are done say how fast it goes, once there are a few of them.
  const enough = done >= 3 && byParts >= 0.2 && done < total;
  return {
    fraction: Math.min(ALMOST, byParts),
    left: enough ? (progress.at / byParts) * (1 - byParts) - (elapsed - progress.at) : null,
    late: false,
  };
}
