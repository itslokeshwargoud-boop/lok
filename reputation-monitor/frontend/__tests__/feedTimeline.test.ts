/**
 * Feed graph timeline accuracy tests (Part 2, Tests 1–5 from the brief).
 * Pure-function tests on `lib/feedTimeline.ts` — no network/model needed.
 */
import { describe, it, expect } from "vitest";
import { buildTimeline, validateTimeline, chooseGranularity, type TimelineInputVideo } from "@/lib/feedTimeline";

function v(publishedAt: string, viewCount = 1000, likeCount = 50, commentCount = 10): TimelineInputVideo {
  return { publishedAt, viewCount, likeCount, commentCount };
}

describe("Feed timeline — granularity by range", () => {
  it("1mo→daily, 3mo→weekly, 6/12/24mo→monthly", () => {
    expect(chooseGranularity(20)).toBe("day");
    expect(chooseGranularity(31)).toBe("day");
    expect(chooseGranularity(60)).toBe("week");
    expect(chooseGranularity(92)).toBe("week");
    expect(chooseGranularity(180)).toBe("month");
    expect(chooseGranularity(365)).toBe("month");
    expect(chooseGranularity(730)).toBe("month");
  });
});

describe("Test 1 — Jan→Jun yields 6 monthly points (zero-filled)", () => {
  const videos = [v("2026-06-10"), v("2026-01-05")]; // only Jan + Jun populated
  const tl = buildTimeline(videos, { startDate: "2026-01-01", endDate: "2026-06-30" });
  it("has exactly 6 monthly buckets", () => {
    expect(tl).toHaveLength(6);
    expect(tl.every((p) => p.granularity === "month")).toBe(true);
    expect(tl.map((p) => p.date)).toEqual(["Jan", "Feb", "Mar", "Apr", "May", "Jun"]);
  });
  it("empty months are present with zero values", () => {
    const feb = tl.find((p) => p.date === "Feb")!;
    expect(feb.videos).toBe(0);
    expect(feb.views).toBe(0);
    expect(tl.find((p) => p.date === "Jan")!.videos).toBe(1);
    expect(tl.find((p) => p.date === "Jun")!.videos).toBe(1);
  });
});

describe("Test 2 — Jan→Dec yields 12 monthly points", () => {
  const tl = buildTimeline([v("2026-03-15"), v("2026-11-20")], { startDate: "2026-01-01", endDate: "2026-12-31" });
  it("has 12 buckets, none skipped", () => {
    expect(tl).toHaveLength(12);
    const val = validateTimeline(tl, [v("2026-03-15"), v("2026-11-20")], { startDate: "2026-01-01", endDate: "2026-12-31" });
    expect(val.ok).toBe(true);
  });
});

describe("Test 3 — Jan→Mar yields a daily/weekly timeline", () => {
  const tl = buildTimeline([v("2026-01-10"), v("2026-02-14"), v("2026-03-01")], { startDate: "2026-01-01", endDate: "2026-03-31" });
  it("uses weekly buckets for a ~3 month range", () => {
    expect(tl.length).toBeGreaterThan(6); // far more than 3 monthly points
    expect(tl[0].granularity).toBe("week");
    const val = validateTimeline(tl, [v("2026-01-10"), v("2026-02-14"), v("2026-03-01")], { startDate: "2026-01-01", endDate: "2026-03-31" });
    expect(val.ok).toBe(true);
  });
});

describe("Test 4 — months with no videos produce zero buckets, never skipped", () => {
  // videos only in Jan and Apr; Feb + Mar must appear as zero
  const videos = [v("2026-01-15", 100000, 5000, 200), v("2026-04-15", 300000, 9000, 400)];
  const tl = buildTimeline(videos, { startDate: "2026-01-01", endDate: "2026-04-30" });
  it("Feb and Mar exist with zero values", () => {
    expect(tl.map((p) => p.date)).toEqual(["Jan", "Feb", "Mar", "Apr"]);
    expect(tl[1].videos).toBe(0);
    expect(tl[2].videos).toBe(0);
    expect(tl[0].views).toBe(100000);
    expect(tl[3].views).toBe(300000);
  });
});

describe("Test 5 — sum(monthly buckets) === collected videos (651)", () => {
  it("every collected video lands in exactly one bucket (no filter → full span)", () => {
    const videos: TimelineInputVideo[] = [];
    const base = new Date("2025-01-01T00:00:00Z").getTime();
    // 651 videos spread across ~18 months
    for (let i = 0; i < 651; i++) {
      const t = base + Math.floor(Math.random() * 540) * 24 * 3600 * 1000;
      videos.push(v(new Date(t).toISOString(), 12000, 600, 80));
    }
    const tl = buildTimeline(videos); // no date filter → min→max span
    const sum = tl.reduce((s, p) => s + p.videos, 0);
    expect(sum).toBe(651); // <-- FAIL condition if not equal
    const val = validateTimeline(tl, videos);
    expect(val.ok).toBe(true);
    expect(val.bucketedVideos).toBe(651);
  });
});

describe("tooltip data — every point exposes videos/views/likes/comments/engagement", () => {
  // 29-day range → daily granularity; the populated day carries the payload.
  const tl = buildTimeline([v("2026-06-10", 1_250_000, 52_000, 4_800)], { startDate: "2026-06-01", endDate: "2026-06-30" });
  it("populated point carries full tooltip payload", () => {
    const pt = tl.find((p) => p.videos > 0)!;
    expect(pt.fullLabel).toContain("Jun 10, 2026");
    expect(pt.views).toBe(1_250_000);
    expect(pt.likes).toBe(52_000);
    expect(pt.comments).toBe(4_800);
    expect(pt.engagement).toBeCloseTo(4.16, 1);
  });
  it("monthly-range tooltip uses full month name + year", () => {
    const monthly = buildTimeline([v("2026-06-10", 1_250_000, 52_000, 4_800)], { startDate: "2026-01-01", endDate: "2026-06-30" });
    const jun = monthly.find((p) => p.videos > 0)!;
    expect(jun.granularity).toBe("month");
    expect(jun.fullLabel).toBe("June 2026");
  });
});

describe("published-date bucketing — NOT current/ingestion date", () => {
  it("an old video lands in its real month, not today", () => {
    const tl = buildTimeline([v("2025-02-15")], { startDate: "2025-01-01", endDate: "2025-12-31" });
    const populated = tl.filter((p) => p.videos > 0);
    expect(populated).toHaveLength(1);
    expect(populated[0].date).toBe("Feb");
    expect(populated[0].fullLabel).toBe("February 2025");
  });
});
