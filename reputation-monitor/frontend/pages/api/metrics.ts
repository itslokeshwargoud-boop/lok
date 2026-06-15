import type { NextApiRequest, NextApiResponse } from "next";
import type { YouTubeVideo } from "./youtube";
import { fetchYouTubeVideos, type YouTubeFetchOptions } from "./youtube";
import { collectYouTubeVideos } from "@/lib/youtube/collectionEngine";
import { buildTimeline } from "@/lib/feedTimeline";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MetricsKPI {
  totalVideos: number;
  totalViews: number;
  totalLikes: number;
  totalComments: number;
  avgViewsPerVideo: number;
  avgLikesPerVideo: number;
  engagementRate: number; // likes / views * 100
}

export interface ChannelBreakdown {
  channel: string;
  videoCount: number;
  totalViews: number;
}

export interface TrendPoint {
  date: string; // axis label, e.g. "Jan", "Jun '25", "Jun 12"
  fullLabel: string; // tooltip label, e.g. "January 2026"
  views: number;
  likes: number;
  comments: number;
  videos: number;
  engagement: number; // %
}

export interface MetricsPayload {
  success: boolean;
  keyword: string;
  videos: YouTubeVideo[];
  kpis: MetricsKPI;
  channelBreakdown: ChannelBreakdown[];
  trend: TrendPoint[];
  error?: string;
  /** Pagination cursor for the next page of feed results, when available. */
  nextPageToken?: string;
  /**
   * Optional, additive collection diagnostics (deep mode only). Existing
   * consumers ignore this field — it never changes the core contract.
   */
  meta?: {
    mode: "deep" | "single";
    uniqueCount?: number;
    queriesIssued?: string[];
    partialErrors?: string[];
    pool?: { total: number; available: number; cooling: number; failed: number };
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function computeKPIs(videos: YouTubeVideo[]): MetricsKPI {
  const totalVideos = videos.length;
  const totalViews = videos.reduce((s, v) => s + v.viewCount, 0);
  const totalLikes = videos.reduce((s, v) => s + v.likeCount, 0);
  const totalComments = videos.reduce((s, v) => s + v.commentCount, 0);
  const avgViewsPerVideo = totalVideos > 0 ? Math.round(totalViews / totalVideos) : 0;
  const avgLikesPerVideo = totalVideos > 0 ? Math.round(totalLikes / totalVideos) : 0;
  const engagementRate = totalViews > 0
    ? parseFloat(((totalLikes / totalViews) * 100).toFixed(2))
    : 0;

  return {
    totalVideos,
    totalViews,
    totalLikes,
    totalComments,
    avgViewsPerVideo,
    avgLikesPerVideo,
    engagementRate,
  };
}

function computeChannelBreakdown(videos: YouTubeVideo[]): ChannelBreakdown[] {
  const map: Record<string, { videoCount: number; totalViews: number }> = {};
  for (const v of videos) {
    const ch = v.channelTitle || "Unknown";
    if (!map[ch]) map[ch] = { videoCount: 0, totalViews: 0 };
    map[ch].videoCount += 1;
    map[ch].totalViews += v.viewCount;
  }
  return Object.entries(map)
    .map(([channel, data]) => ({ channel, ...data }))
    .sort((a, b) => b.totalViews - a.totalViews);
}

function computeTrend(
  videos: YouTubeVideo[],
  range?: { startDate?: string; endDate?: string },
): TrendPoint[] {
  // Continuous, zero-filled timeline bucketed by ACTUAL publishedAt. Respects
  // the selected date range; never skips periods. See lib/feedTimeline.ts.
  const points = buildTimeline(
    videos.map((v) => ({
      publishedAt: v.publishedAt,
      viewCount: v.viewCount,
      likeCount: v.likeCount,
      commentCount: v.commentCount,
    })),
    range ?? {},
  );
  return points.map((p) => ({
    date: p.date,
    fullLabel: p.fullLabel,
    views: p.views,
    likes: p.likes,
    comments: p.comments,
    videos: p.videos,
    engagement: p.engagement,
  }));
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<MetricsPayload>
) {
  const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";

  // Timeline mode support — passed through to fetchYouTubeVideos
  const rawStart = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
  const rawEnd = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
  const dateRx = /^\d{4}-\d{2}-\d{2}$/;
  // Optional pagination cursor — forwarded to the YouTube fetch when present.
  const pageToken = typeof req.query.pageToken === "string" && req.query.pageToken.trim()
    ? req.query.pageToken.trim()
    : undefined;
  const fetchOptions: YouTubeFetchOptions = {
    ...(dateRx.test(rawStart) && dateRx.test(rawEnd) && rawStart <= rawEnd
      ? { startDate: rawStart, endDate: rawEnd }
      : {}),
    ...(pageToken ? { pageToken } : {}),
  };


  if (!keyword) {
    return res.status(400).json({
      success: false,
      keyword: "",
      videos: [],
      kpis: { totalVideos: 0, totalViews: 0, totalLikes: 0, totalComments: 0, avgViewsPerVideo: 0, avgLikesPerVideo: 0, engagementRate: 0 },
      channelBreakdown: [],
      trend: [],
      error: "Missing keyword parameter",
    });
  }

  // No CDN caching — Feed data must be fresh on every request
  res.setHeader("Cache-Control", "no-store, must-revalidate");

  // -------------------------------------------------------------------------
  // Collection mode selection
  //  • Default → DEEP multi-key parallel collection (query expansion +
  //    pagination + dedup) so the dashboard renders the full unique dataset.
  //  • When an explicit `pageToken` is supplied → legacy single-page fetch
  //    (preserves incremental pagination callers / backward compatibility).
  //  • `?shallow=1` forces the legacy single-page path on demand.
  // -------------------------------------------------------------------------
  const shallowRequested = req.query.shallow === "1" || req.query.shallow === "true";
  const useDeep = !pageToken && !shallowRequested;

  try {
    let videos: YouTubeVideo[];
    let nextPageToken: string | undefined;
    let topLevelError: string | undefined;
    let meta: MetricsPayload["meta"];

    if (useDeep) {
      // Pass timeline window through to the collector when present.
      const collection = await collectYouTubeVideos(keyword, {
        startDate: fetchOptions.startDate,
        endDate: fetchOptions.endDate,
      });
      videos = collection.videos;
      topLevelError = collection.error;
      meta = {
        mode: "deep",
        uniqueCount: collection.uniqueCount,
        queriesIssued: collection.queriesIssued,
        partialErrors: collection.partialErrors,
        pool: {
          total: collection.poolStats.total,
          available: collection.poolStats.available,
          cooling: collection.poolStats.cooling,
          failed: collection.poolStats.failed,
        },
      };
      // eslint-disable-next-line no-console
      console.info(
        `[api/metrics] DEEP keyword="${keyword}" videos=${videos.length} ` +
        `queries=${collection.queriesIssued.length} ` +
        `keys(avail/total)=${meta.pool?.available}/${meta.pool?.total} ` +
        `partialErrors=${collection.partialErrors.length}`
      );
    } else {
      const result = await fetchYouTubeVideos(keyword, fetchOptions);
      videos = result.videos;
      nextPageToken = result.nextPageToken;
      topLevelError = result.error;
      meta = { mode: "single" };
      // eslint-disable-next-line no-console
      console.info(
        `[api/metrics] SINGLE keyword="${keyword}" videos=${videos.length} ` +
        `pageToken=${pageToken ? "yes" : "no"}`
      );
    }

    if (!videos || videos.length === 0) {
      return res.status(200).json({
        success: true,
        keyword,
        videos: [],
        kpis: { totalVideos: 0, totalViews: 0, totalLikes: 0, totalComments: 0, avgViewsPerVideo: 0, avgLikesPerVideo: 0, engagementRate: 0 },
        channelBreakdown: [],
        trend: [],
        error: topLevelError ?? undefined,
        nextPageToken,
        meta,
      });
    }

    const kpis = computeKPIs(videos);
    const channelBreakdown = computeChannelBreakdown(videos);
    const trend = computeTrend(videos, {
      startDate: fetchOptions.startDate,
      endDate: fetchOptions.endDate,
    });

    return res.status(200).json({
      success: true,
      keyword,
      videos,
      kpis,
      channelBreakdown,
      trend,
      nextPageToken,
      meta,
    });
  } catch (err) {
    const message = err instanceof Error
      ? (err.name === "AbortError" ? "Request timed out" : err.message)
      : "Unknown error";

    return res.status(200).json({
      success: true,
      keyword,
      videos: [],
      kpis: { totalVideos: 0, totalViews: 0, totalLikes: 0, totalComments: 0, avgViewsPerVideo: 0, avgLikesPerVideo: 0, engagementRate: 0 },
      channelBreakdown: [],
      trend: [],
      error: message,
    });
  }
}
