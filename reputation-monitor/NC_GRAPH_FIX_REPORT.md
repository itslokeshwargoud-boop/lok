# NC Intelligence Quality + Feed Graph — Fix Report

All figures below come from real test runs in this codebase (`npx tsc` clean;
`next build` exit 0; **44/44 NC + timeline tests passing**). Items needing real
Telugu YouTube data are marked ✗ NOT VERIFIED, consistent with prior phases.

---

## PART 1 — NC INTELLIGENCE QUALITY

### Root cause of under-detection (1061 collected → 5 flagged)
1. **Title-heavy flagging** — videos only flagged when titles contained English
   negativity; neutral-titled Telugu videos with toxic *spoken* content were missed.
2. **English-only discovery** — search missed Telugu-script / transliterated /
   hashtag references, so negative channels were never collected.
3. **Title-priority evidence + generic narratives** ("Mixed", "Performance
   criticism") gave nothing actionable.
4. **No repeated-targeting measurement** — coordinated 72h bursts were invisible.

### Fixes (exact files)
| Problem | Fix | File |
| --- | --- | --- |
| 1 Title-heavy | Transcript-primary weighting (60/15/10/5/5/5); flag on toxic transcript even with neutral title/comments | `lib/nc/signalWeights.ts`, `lib/nc/ncEngine.ts` |
| 2 Discovery | Target Expansion Engine — Telugu/Unicode/romanized/nickname/alias **+ hashtags**; collect-first, classify-later | `lib/nc/targetExpansion.ts`, `lib/dataIngestion.ts`, `lib/youtube/collectionEngine.ts` |
| 3 Evidence | Transcript evidence w/ timestamp+confidence+narrative, priority Transcript>Comment>OCR>Title | `lib/nc/evidenceEngine.ts`, `lib/nc/signalWeights.ts` |
| 4 Narratives | Specific families: flop, fake collections, boycott, career decline, overhype, paid promotion (+ existing industry politics, fan war) | `lib/nc/types.ts`, `lib/nc/narrativeEngine.ts` |
| 5 Repeated targeting | Repeated Targeting Score 0–100 over a 72h sliding window | `lib/nc/ncEngine.ts` |
| Title cap | "Title alone can never be HIGH" — capped at MEDIUM at both video and channel level | `lib/nc/ncEngine.ts` |

### Transcript Intelligence Report
- ✅ VERIFIED: a neutral-title video (`Prabhas Latest Interview`) with toxic
  transcript (`audience ni mosam chestunnaru…`) is flagged from speech alone, and
  the drawer shows timestamped transcript evidence ahead of title evidence
  (`ncTelugu.test.ts`, `ncAudit.test.ts`).
- ✗ NOT VERIFIED: real coverage / transcript-driven discovery share on real
  Telugu videos — requires the runner with API keys + GPU (see prior phase).

### Telugu Discovery Report (✅ VERIFIED, deterministic)
`expandTarget("Prabhas")` now yields **25** queries including hashtags:
`#Prabhas, #Darling, #DarlingPrabhas, #RebelStar, #PrabhasAnna, …`.
Aliases resolve for Ram Charan (`చరణ్`, `Mega Power Star`, `మెగా పవర్ స్టార్`,
`Cherry`) and Peddi (`పెద్ది`). Discovery collects all variants first; negativity
is classified after collection (no English pre-filter).

### Repeated Targeting Report (✅ VERIFIED, deterministic)
5 flagged uploads on the same target within ~72h →
`{ score: 80, burstCount: 5, windowStart…windowEnd }`. A single upload scores 0;
uploads spread beyond 72h are not counted as one burst.

---

## PART 2 — FEED GRAPH (✅ VERIFIED, 10/10 tests)

### Root cause
`computeTrend` in `pages/api/metrics.ts` bucketed by `publishedAt` **correctly**,
but only emitted months that *had* videos — no zero-fill, no continuous range,
no granularity selection, and a month-only axis label that collides across years.
Result: sparse/missing months looked like a single "Jun" bucket.

### Fix (exact files)
- New pure builder `lib/feedTimeline.ts`: continuous timeline bucketed by real
  `publishedAt`; granularity by span (≤1mo daily, ≤3mo weekly, else monthly);
  **zero-fills every missing period**; `validateTimeline` asserts
  `sum(buckets.videos) == in-range videos`.
- `pages/api/metrics.ts`: `computeTrend` now delegates to `buildTimeline`, passes
  the selected date range, and `TrendPoint` gained `comments`, `engagement`,
  `fullLabel`.
- `components/reputation-os/KeywordInsightsPanels.tsx`: rich tooltip
  (Month / Videos / Views / Likes / Comments / Engagement).

### Before / After (real harness output, Jan→Jun, videos only in Jan/Apr/Jun)
- **Before:** only `Jan, Apr, Jun` emitted → 3 points; Feb/Mar/May silently dropped.
- **After:** `Jan(1), Feb(0), Mar(0), Apr(1), May(0), Jun(1)` → **6 continuous
  points, zero-filled**, none skipped.

### Validation results (✅ VERIFIED)
- Test 1 — Jan→Jun → 6 monthly points (zero-filled). PASS
- Test 2 — Jan→Dec → 12 monthly points, none skipped. PASS
- Test 3 — Jan→Mar → weekly timeline. PASS
- Test 4 — empty months present as zero buckets. PASS
- Test 5 — 651 videos → `sum(buckets.videos) == 651`. PASS
- Published-date bucketing (not current/ingestion date). PASS

---

## PRODUCTION READINESS
- ✅ Deterministic logic (discovery expansion, transcript-first flagging, repeated
  targeting, specific narratives, title cap, timeline) — implemented, typechecked,
  44/44 tests, build green.
- ⚠️ Model-backed paths (faster-whisper, e5, Detoxify) — real integration code,
  model-optional, **not runnable in this sandbox** (no weights/GPU/network).
- ✗ Real-world Telugu validation (50 channels / 500–1000 videos) — **NOT VERIFIED
  here**; run `scripts/realworld/nc_validation_runner.ts` with API keys + GPU to
  produce measured Reports 1–10.

### Success criteria status
- Which Telugu channels repeatedly spread negatives? → Repeated Targeting Score (logic ✅; real data ✗).
- Which channels missed without transcript? → transcript-only audit (logic ✅; real data ✗).
- Exact transcript evidence + timestamps? → ✅ implemented + verified on synthetic.
- Graph: when/how-many/trend, no month skipped? → ✅ VERIFIED.
