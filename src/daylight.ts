/** The clock of the world: one day, the hour, and the color of the light. */

/** One full day, in milliseconds of real time. */
export const DAY_MS = 8 * 60 * 1000;
/** Hour of the day at the start of the cycle. */
const DAY_START = 9;

/** Hour forced by `?hora=22`, for tests. Read once: the join rewrites the URL. */
const FORCED_HOUR = (() => {
  const raw = new URLSearchParams(location.search).get('hora');
  return raw === null ? NaN : Number(raw);
})();

/**
 * Hour of the day, 0..24. The clock is the wall clock, so every player and
 * every reload sees the same hour.
 */
export function dayHour(now = Date.now()): number {
  return Number.isFinite(FORCED_HOUR)
    ? ((FORCED_HOUR % 24) + 24) % 24
    : ((now / DAY_MS) * 24 + DAY_START) % 24;
}

export interface DayLight {
  /** 0 in full day, 1 in full night. */
  night: number;
  /** Multiply color and strength over the whole frame. */
  tint: string;
  alpha: number;
  /** Screen strength: lifts the dark side a little at night. */
  liftAlpha: number;
}

/** Light of the day at `now`. `?hora=22` freezes the clock for a test. */
export function dayLight(now = Date.now()): DayLight {
  const hour = dayHour(now);
  const sun = Math.sin(((hour - 6) / 12) * Math.PI);
  const night = Math.max(0, Math.min(1, -sun / 0.45));
  // The warm light fades through the horizon instead of stopping at it: a hard
  // cut at sunset flashed the screen brighter for one frame every cycle.
  const gold = Math.max(0, 1 - Math.abs(sun) / 0.5);
  return {
    night,
    tint: night > gold ? 'rgb(58,80,132)' : 'rgb(255,150,70)',
    alpha: Math.max(night * 0.86, gold * 0.4),
    liftAlpha: night * 0.03,
  };
}
