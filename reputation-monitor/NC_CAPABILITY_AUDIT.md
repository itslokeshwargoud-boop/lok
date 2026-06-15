# NC Telugu Intelligence — Capability Audit & ROI Roadmap

Grounded in direct inspection of `reputation-monitor/backend/modules/nc/` and
`frontend/lib/nc/`. No fabricated status. Where a capability is real integration
code that cannot execute in this sandbox (no model weights / no GPU / no
network), it is marked **model-optional, not runtime-verified here** rather than
claimed as working.

---

## 1. Current capability audit — the 10 required technologies

| # | Technology | Status | File-level evidence |
| --- | --- | --- | --- |
| 1 | **Faster-Whisper large-v3** | ✅ IMPLEMENTED (model-optional) | `transcript_service.py` — `MODEL_SIZE="large-v3"`, `from faster_whisper import WhisperModel`, `_transcribe_faster` (vad_filter, beam_size, avg_logprob confidence); openai-whisper fallback `_transcribe_openai` |
| 2 | **IndicBERT** | ❌ NOT IMPLEMENTED | no reference anywhere in repo |
| 3 | **MuRIL** | ❌ NOT IMPLEMENTED | no reference anywhere in repo |
| 4 | **multilingual-e5-large** | ✅ IMPLEMENTED (model-optional) | `embeddings_service.py` — `_DEFAULT_MODEL="intfloat/multilingual-e5-large"`, mpnet fallback, FAISS index |
| 5 | **GLiNER** (entity/target NER) | ❌ NOT IMPLEMENTED | no NER model; target detection is string/alias matching (`targetExpansion.mentionsTarget`), not entity recognition |
| 6 | **PyAnnote** (diarization) | ❌ NOT IMPLEMENTED | no reference; transcripts are not speaker-attributed |
| 7 | **Detoxify** | ⚠️ PARTIALLY IMPLEMENTED | `toxicity_service.py` — lazy `Detoxify("multilingual")`, `source="detoxify+lexicon"`; **lexicon-first**, Detoxify enriches only when weights present (absent here) |
| 8 | **EasyOCR** | ⚠️ PARTIALLY IMPLEMENTED | `ocr_service.py` — "EasyOCR-based", model-optional; OCR signal is wired in backend pipeline but not in the live frontend path |
| 9 | **FAISS / Qdrant** | ✅ FAISS IMPLEMENTED · Qdrant ❌ | `embeddings_service.py` — `VectorIndex` (FAISS `IndexFlatIP`, cosine, incremental add, persist/reload, brute-force fallback). Qdrant not used |
| 10 | **LLM Narrative Analysis** | ❌ NOT IMPLEMENTED | `narrative_service.py` / `narrativeEngine.ts` use embeddings + DBSCAN/TF-IDF clustering + keyword signposting (`TYPE_SIGNALS`). No LLM reasoning layer ("who is targeted / what claim") |

**Summary:** transcription, multilingual embeddings, and vector search are real
(model-optional). Toxicity + OCR are partial (lexicon/heuristic now, model later).
**The four true zeros are IndicBERT, MuRIL, GLiNER, PyAnnote, and the LLM narrative
layer** — and these are exactly what would lift narratives above generic labels.

---

## 2. Missing capability audit (root of "intelligence-light")

The generic output ("Mixed", "Performance Criticism") has three real causes:

1. **No LLM/transformer narrative reasoning.** Labels come from keyword
   signposting over cluster key-terms. With weak/absent transcript text the
   signposts don't fire → generic label. *Fix: items #2/#3/#10.*
2. **No NER target attribution.** The system knows the *search* target but not
   *who a sentence is about* (GLiNER would extract "Peddi", "Ram Charan" from
   spoken text). *Fix: item #5.*
3. **Transcript text is the bottleneck.** Everything downstream is only as good
   as transcript coverage, which is model-gated (faster-whisper) and unrun here.

---

## 3. Exact files to modify (for each upgrade)

| Upgrade | Files |
| --- | --- |
| LLM narrative layer | new `backend/modules/nc/llm_narrative_service.py`; wire into `narrative_service.py` + `scoring_pipeline.py`; new evidence type in `evidenceEngine.ts` |
| Telugu encoder (IndicBERT/MuRIL) for toxicity+stance | `toxicity_service.py` (add encoder-backed classifier head), `model_registry.py` (register loaders) |
| GLiNER target/claim NER | new `backend/modules/nc/ner_service.py`; consume in `narrative_service.py` (claim → target binding) |
| PyAnnote diarization | `transcript_service.py` (attach speaker ids to segments), `nc_transcript_segment.py` (+`speaker` col, new migration) |
| Detoxify/EasyOCR activation | already wired; needs weights + GPU host, no code change |

---

## 4. Production architecture upgrades (intelligence pipeline)

```
audio → faster-whisper large-v3 (✅) → PyAnnote diarization (❌)
      → transcript segments (✅ stored)
      → GLiNER target+claim extraction (❌)      ─┐
      → IndicBERT/MuRIL stance+toxicity (❌)       ├─→ LLM narrative reasoning (❌)
      → e5-large embeddings + FAISS (✅)          ─┘     → explainable evidence
      → repeated-targeting / amplification (✅)
```
The ✅ spine (transcribe → embed → cluster → repeated-targeting) exists. The ❌
nodes are the semantic-reasoning layer that turns segments into named,
explainable narratives.

---

## 5. Telugu intelligence gap analysis

- ✅ Telugu Unicode + romanized + code-mix **normalization** exists
  (`preprocess.ts`, `toxicityLexicon.ts`, backend `toxicity_service.py` Telugu
  terms incl. మోసం/mosam/fake ra/collections fake/paid batch/industry politics).
- ✅ Specific narrative families exist as labels (flop, fake collections,
  boycott, career decline, overhype, paid promotion, fan war, industry politics).
- ❌ But labelling is **lexical**, not learned. Telugu paraphrase/slang outside
  the lexicon is missed. A Telugu encoder (MuRIL/IndicBERT) + LLM reasoning is
  what generalizes beyond the keyword list.

---

## 6. Real-world validation plan (unchanged, honest)

✗ **NOT VERIFIED in this environment** — verified blockers: YouTube Data API and
caption endpoints return HTTP 403 here, no API key, no model weights. Per the
brief ("DO NOT USE SYNTHETIC DATA"), no numbers are invented.

The instrument exists and is typechecked: `scripts/realworld/nc_validation_runner.ts`
+ `channels.telugu.json` (50-channel seed). Run with `YOUTUBE_API_KEY` + network
+ a GPU host (for faster-whisper) to measure: transcript-only / title-only / both
discoveries, false pos/neg, missed channels, transcript coverage — via the audit
harness `lib/nc/transcriptAudit.ts` (`runFullAudit`).

### MOST IMPORTANT QUESTION — channels missed if transcript disabled
✗ **NOT VERIFIED (no real data).** The measurement mechanism is implemented and
unit-tested: `transcriptOnlyChannelReport()` returns channels where *every*
flagged video is transcript-driven (zero title/comment signal) — i.e. exactly the
channels that vanish without transcripts. Run the runner to get the real count.

---

## 7. Expected impact of each upgrade

| Upgrade | Expected impact | Confidence |
| --- | --- | --- |
| Run faster-whisper at scale (have code, need GPU) | Unlocks the entire transcript-first signal; converts ✗ metrics to ✓ | High |
| LLM narrative reasoning | Eliminates generic labels; produces "who/what claim" explainable evidence | High |
| GLiNER target/claim NER | Correct per-sentence target attribution; multi-target videos handled | Med-High |
| MuRIL/IndicBERT toxicity+stance | Generalizes Telugu detection beyond the lexicon | Med-High |
| PyAnnote diarization | Attributes claims to the speaker (creator vs guest) | Medium |
| Qdrant (vs FAISS) | Operational scale/persistence; not an accuracy gain | Low (infra) |

---

## 8. Final roadmap ranked by ROI

1. **Run the existing model-optional pipeline on a GPU host with real data.**
   Highest ROI — no new code; turns transcription/embeddings/toxicity/OCR from
   "integrated but unrun" into measured intelligence, and answers the most
   important question.
2. **LLM narrative reasoning layer** (`llm_narrative_service.py`). Biggest
   accuracy lift for the generic-label problem; explainable "who/what claim".
3. **GLiNER target/claim NER.** Correct attribution; enables multi-target.
4. **MuRIL/IndicBERT Telugu encoder** for toxicity+stance. Generalization.
5. **PyAnnote diarization.** Speaker attribution of claims.
6. **Qdrant migration.** Infra/scale only — lowest intelligence ROI.

> Bottom line: the engineering spine (discovery → transcript-first scoring →
> evidence → repeated targeting → vector search) is implemented and tested. The
> remaining intelligence gains are a **semantic-reasoning layer (LLM + Telugu
> encoder + NER)** and, above all, **executing the model-backed pipeline on real
> data** — which cannot happen in this sandbox but is fully specified and
> instrumented to run where weights, GPU, and YouTube access exist.
