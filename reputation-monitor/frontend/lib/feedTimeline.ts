/**
 * Feed timeline builder (pure, testable).
 *
 * Fixes the Feed graph bucketing bug: videos are placed into buckets by their
 * actual `publishedAt`, the timeline is CONTINUOUS over the selected range (or
 * over min→max publishedAt when no range is given) with granularity chosen by
 * span, and EVERY period in range is emitted — missing periods are zero-filled
 * so no month/week/day ever disappears.
 *
 * Invariant (validated by tests): sum(point.videos) over the timeline equals the
 * number of videos whose publishedAt falls within the range.
 */

export type Granularity = "day" | "week" | "month";

export interface TimelinePoint {
  /** Concise axis label, e.g. "Jun", "Jun '25", "Jun 12". */
  date: string;
  /** Tooltip label, e.g. "June 2026", "Jun 12, 2026", "Week of Jun 09, 2026". */
  fullLabel: string;
  /** ISO date (UTC) of the bucket start — stable key. */
  periodStart: string;
  granularity: Granularity;
  views: number;
  likes: number;
  comments: number;
  videos: number;
  /** Engagement % = likes / views * 100 (0 when no views). */
  engagement: number;
}

export interface TimelineInputVideo {
  publishedAt: string;
  viewCount: number;
  likeCount: number;
  commentCount: number;
}

export interface TimelineOptions {
  /** Inclusive range start "YYYY-MM-DD". Defaults to earliest publishedAt. */
  startDate?: string;
  /** Inclusive range end "YYYY-MM-DD". Defaults to latest publishedAt. */
  endDate?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Choose bucket granularity from the range span in days. */
export function chooseGranularity(spanDays: number): Granularity {
  if (spanDays <= 31) return "day";
  if (spanDays <= 92) return "week"; // ~3 months
  return "month";
}

function utc(y: number, m: number, d: number): number {
  return Date.UTC(y, m, d);
}

/** Start of the period (UTC ms) containing `t` for the given granularity. */
function periodStartMs(t: number, g: Granularity, anchorMs: number): number {
  const d = new Date(t);
  if (g === "month") return utc(d.getUTCFullYear(), d.getUTCMonth(), 1);
  if (g === "day") return utc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  // week: aligned to the anchor (range start), 7-day steps
  const offset = Math.floor((t - anchorMs) / (7 * DAY_MS));
  return anchorMs + offset * 7 * DAY_MS;
}

/** Next period start after `startMs`. */
function nextPeriodMs(startMs: number, g: Granularity): number {
  if (g === "day") return startMs + DAY_MS;
  if (g === "week") return startMs + 7 * DAY_MS;
  const d = new Date(startMs);
  return utc(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function labels(startMs: number, g: Granularity, multiYear: boolean): { date: string; fullLabel: string } {
  const d = new Date(startMs);
  const mo = d.getUTCMonth();
  const yr = d.getUTCFullYear();
  const day = d.getUTCDate();
  if (g === "month") {
    return {
      date: multiYear ? `${MONTHS[mo]} '${String(yr).slice(2)}` : MONTHS[mo],
      fullLabel: `${MONTHS_LONG[mo]} ${yr}`,
    };
  }
  if (g === "day") {
    return { date: `${MONTHS[mo]} ${day}`, fullLabel: `${MONTHS[mo]} ${String(day).padStart(2, "0")}, ${yr}` };
  }
  return {
    date: `${MONTHS[mo]} ${day}`,
    fullLabel: `Week of ${MONTHS[mo]} ${String(day).padStart(2, "0")}, ${yr}`,
  };
}

function parseDateMs(s: string): number | null {
  const t = new Date(s).getTime();
  return Number.isNaN(t) ? null : t;
}

/** Parse a "YYYY-MM-DD" filter date as UTC midnight. */
function parseFilterMs(s: string | undefined, endOfDay = false): number | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  return endOfDay ? utc(y, m - 1, d) + DAY_MS - 1 : utc(y, m - 1, d);
}

/**
 * Build a continuous, zero-filled timeline from videos. Returns [] only when
 * there are no videos AND no explicit range.
 */
export function buildTimeline(
  videos: TimelineInputVideo[],
  options: TimelineOptions = {},
): TimelinePoint[] {
  const parsed = videos
    .map((v) => ({
      t: parseDateMs(v.publishedAt),
      views: v.viewCount || 0,
      likes: v.likeCount || 0,
      comments: v.commentCount || 0,
    }))
    .filter((v): v is { t: number; views: number; likes: number; comments: number } => v.t !== null);

  const filterStart = parseFilterMs(options.startDate, false);
  const filterEnd = parseFilterMs(options.endDate, true);

  // Determine the range. Explicit filter wins; else min→max publishedAt.
  let rangeStart: number | null = filterStart;
  let rangeEnd: number | null = filterEnd;
  if (rangeStart === null || rangeEnd === null) {
    if (parsed.length === 0) return [];
    const times = parsed.map((v) => v.t);
    if (rangeStart === null) rangeStart = Math.min(...times);
    if (rangeEnd === null) rangeEnd = Math.max(...times);
  }
  if (rangeStart > rangeEnd) [rangeStart, rangeEnd] = [rangeEnd, rangeStart];

  const spanDays = (rangeEnd - rangeStart) / DAY_MS;
  const g = chooseGranularity(spanDays);
  const multiYear = new Date(rangeStart).getUTCFullYear() !== new Date(rangeEnd).getUTCFullYear();

  // Align the first bucket to the period containing rangeStart.
  const anchor = g === "day"
    ? utc(new Date(rangeStart).getUTCFullYear(), new Date(rangeStart).getUTCMonth(), new Date(rangeStart).getUTCDate())
    : rangeStart;
  const firstBucket = periodStartMs(rangeStart, g, anchor);

  // Build every bucket from first → rangeEnd (inclusive), zero-filled.
  const buckets: TimelinePoint[] = [];
  const indexByStart = new Map<number, number>();
  let cur = firstBucket;
  let guard = 0;
  while (cur <= rangeEnd && guard < 100000) {
    const { date, fullLabel } = labels(cur, g, multiYear);
    indexByStart.set(cur, buckets.length);
    buckets.push({
      date, fullLabel,
      periodStart: new Date(cur).toISOString().slice(0, 10),
      granularity: g,
      views: 0, likes: 0, comments: 0, videos: 0, engagement: 0,
    });
    cur = nextPeriodMs(cur, g);
    guard++;
  }
  if (buckets.length === 0) return [];

  // Assign each in-range video to its bucket.
  for (const v of parsed) {
    if (v.t < rangeStart || v.t > rangeEnd) continue; // respect the range
    const bStart = periodStartMs(v.t, g, anchor);
    let idx = indexByStart.get(bStart);
    if (idx === undefined) {
      // Numerical edge (e.g., week alignment) — find the containing bucket.
      idx = buckets.findIndex((_, i) => {
        const s = startMsOf(buckets[i]);
        const e = i + 1 < buckets.length ? startMsOf(buckets[i + 1]) : rangeEnd! + 1;
        return v.t >= s && v.t < e;
      });
      if (idx < 0) continue;
    }
    const b = buckets[idx];
    b.views += v.views;
    b.likes += v.likes;
    b.comments += v.comments;
    b.videos += 1;
  }

  for (const b of buckets) {
    b.engagement = b.views > 0 ? parseFloat(((b.likes / b.views) * 100).toFixed(2)) : 0;
  }
  return buckets;
}

function startMsOf(p: TimelinePoint): number {
  return new Date(`${p.periodStart}T00:00:00Z`).getTime();
}

/**
 * Validate a built timeline against the source videos: every in-range video is
 * accounted for in exactly one bucket and no period is skipped.
 */
export function validateTimeline(
  timeline: TimelinePoint[],
  videos: TimelineInputVideo[],
  options: TimelineOptions = {},
): { ok: boolean; expectedVideos: number; bucketedVideos: number; reason?: string } {
  const filterStart = parseFilterMs(options.startDate, false);
  const filterEnd = parseFilterMs(options.endDate, true);
  let rangeStart = filterStart;
  let rangeEnd = filterEnd;
  const times = videos.map((v) => parseDateMs(v.publishedAt)).filter((t): t is number => t !== null);
  if (rangeStart === null) rangeStart = times.length ? Math.min(...times) : 0;
  if (rangeEnd === null) rangeEnd = times.length ? Math.max(...times) : 0;
  const expectedVideos = times.filter((t) => t >= rangeStart! && t <= rangeEnd!).length;
  const bucketedVideos = timeline.reduce((s, p) => s + p.videos, 0);
  if (bucketedVideos !== expectedVideos) {
    return { ok: false, expectedVideos, bucketedVideos, reason: "sum(buckets.videos) != in-range videos" };
  }
  // No skipped periods: each consecutive bucket start equals the previous next-start.
  for (let i = 1; i < timeline.length; i++) {
    const prevNext = nextPeriodMs(startMsOf(timeline[i - 1]), timeline[i - 1].granularity);
    if (startMsOf(timeline[i]) !== prevNext) {
      return { ok: false, expectedVideos, bucketedVideos, reason: `gap before ${timeline[i].date}` };
    }
  }
  return { ok: true, expectedVideos, bucketedVideos };
}
