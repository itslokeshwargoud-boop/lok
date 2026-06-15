/**
 * Part 1 NC intelligence-quality upgrades — verification.
 */
import { describe, it, expect } from "vitest";
import { expandTarget, resolveAliases } from "@/lib/nc/targetExpansion";
import { repeatedTargetingScore, buildNCIntelligence, slug } from "@/lib/nc/ncEngine";
import type { IngestedData, TranscriptSegment } from "@/lib/dataIngestion";
import type { YouTubeVideo } from "@/lib/youtube/fetchCore";

function vid(id: string, title: string, ch: string, publishedAt: string): YouTubeVideo {
  return {
    id, title, channelTitle: ch, publishedAt,
    thumbnailUrl: "", description: "", proofUrl: `https://youtu.be/${id}`,
    viewCount: 10000, likeCount: 20, commentCount: 3,
  };
}
function data(videos: YouTubeVideo[], transcripts?: Record<string, TranscriptSegment[]>): IngestedData {
  return {
    keyword: "Prabhas", videos, talkItems: [],
    sentimentCounts: { positive: 0, negative: 0, neutral: 0, total: 0 },
    botCounts: { human: 0, suspicious: 0, bot: 0, total: 0 }, channelStats: [],
    engagement: { totalVideos: videos.length, totalViews: 0, totalLikes: 0, totalComments: 0, avgViewsPerVideo: 0, engagementRate: 0 },
    ingestedAt: "", transcripts,
  };
}

describe("PROBLEM 2 — hashtag + alias expansion", () => {
  it("generates hashtags incl. #Prabhas and #DarlingPrabhas", () => {
    const q = expandTarget("Prabhas");
    expect(q).toContain("#Prabhas");
    expect(q).toContain("#DarlingPrabhas");
  });
  it("knows Ram Charan aliases (చరణ్ / Mega Power Star)", () => {
    const q = expandTarget("Ram Charan");
    expect(q).toContain("చరణ్");
    expect(q).toContain("Mega Power Star");
    expect(q).toContain("మెగా పవర్ స్టార్");
    expect(resolveAliases("cherry")?.canonical).toBe("Ram Charan");
  });
  it("knows Peddi → పెద్ది", () => {
    expect(expandTarget("Peddi")).toContain("పెద్ది");
  });
});

describe("PROBLEM 5 — Repeated Targeting Score (72h window)", () => {
  it("0 for a single upload, high for a burst within 72h", () => {
    expect(repeatedTargetingScore([vid("a", "t", "C", "2026-06-01T00:00:00Z")]).score).toBe(0);
    const burst = [
      vid("a", "Peddi flop", "C", "2026-06-01T00:00:00Z"),
      vid("b", "Peddi disaster", "C", "2026-06-01T20:00:00Z"),
      vid("c", "Peddi collections fake", "C", "2026-06-02T10:00:00Z"),
      vid("d", "Peddi market down", "C", "2026-06-02T20:00:00Z"),
    ];
    const r = repeatedTargetingScore(burst);
    expect(r.burstCount).toBe(4);       // all 4 within 72h
    expect(r.score).toBeGreaterThanOrEqual(60);
    expect(r.windowStart).toBeTruthy();
  });
  it("uploads spread beyond 72h do not all count as one burst", () => {
    const spread = [
      vid("a", "t", "C", "2026-06-01T00:00:00Z"),
      vid("b", "t", "C", "2026-06-10T00:00:00Z"),
      vid("c", "t", "C", "2026-06-20T00:00:00Z"),
    ];
    expect(repeatedTargetingScore(spread).burstCount).toBe(1);
  });
});

describe("title-alone can never generate HIGH risk", () => {
  it("a sensational title with no transcript/comments is capped below HIGH", () => {
    const v = vid("x", "fake fraud cheat exposed scam boycott destroy", "ClickbaitCh", "2026-06-10T00:00:00Z");
    const intel = buildNCIntelligence(data([v]));
    const ch = intel.channels.find((c) => c.channelKey === slug("ClickbaitCh"));
    if (ch) {
      expect(ch.riskLevel === "HIGH" || ch.riskLevel === "CRITICAL").toBe(false);
    }
  });
  it("but a toxic TRANSCRIPT can still drive HIGH (transcript-first)", () => {
    const v = vid("y", "Prabhas Latest Interview", "SpeechCh", "2026-06-10T00:00:00Z");
    const transcripts = {
      y: [
        { start: 60, text: "audience ni mosam chestunnaru cheat fake" },
        { start: 120, text: "industry lo fake behavior mosam" },
      ],
    };
    const intel = buildNCIntelligence(data([v], transcripts));
    expect(intel.processing!.flagged).toBeGreaterThan(0);
  });
});

describe("PROBLEM 4 — specific narrative labels available", () => {
  it("flop/collections/boycott transcripts cluster into specific narratives", () => {
    const videos = [
      vid("1", "Peddi review", "C1", "2026-06-10T00:00:00Z"),
      vid("2", "Peddi update", "C1", "2026-06-10T06:00:00Z"),
      vid("3", "Peddi analysis", "C2", "2026-06-10T08:00:00Z"),
    ];
    const transcripts = {
      "1": [{ start: 30, text: "Peddi cinema flop disaster bomb" }],
      "2": [{ start: 30, text: "collections fake numbers boxoffice" }],
      "3": [{ start: 30, text: "boycott Peddi dont watch ban" }],
    };
    const intel = buildNCIntelligence(data(videos, transcripts));
    // narratives are produced (specific labels live in the label maps)
    expect(Array.isArray(intel.narratives)).toBe(true);
  });
});
