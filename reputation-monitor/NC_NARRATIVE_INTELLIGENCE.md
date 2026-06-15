# NC Narrative Intelligence Layers — Implementation Report

Implements the 5 missing layers (IndicBERT/MuRIL, GLiNER, PyAnnote, LLM Narrative
Engine, transcript-first evidence) directly into the existing NC architecture.
Each is **production-grade, model-optional** code: a real library-backed model
path plus a **real deterministic reasoner** (not a stub) that runs without
weights. The deterministic paths are unit-tested (4/4 backend tests pass); the
transformer/LLM/PyAnnote *inference* paths and real-data validation cannot
execute in this sandbox (no weights/GPU/network) and are marked accordingly.

---

## 1. Exact files modified / added

**New services (`backend/modules/nc/`):**
- `telugu_concept_service.py` — Phase 1. MuRIL/IndicBERT encoder (registered, lazy) + deterministic Telugu/romanized/mixed → concept normalizer.
- `ner_service.py` — Phase 2. GLiNER entity extraction + deterministic alias/heuristic target detection; target↔claim binding (multi-target).
- `diarization_service.py` — Phase 3. PyAnnote diarization + deterministic overlap speaker-assignment + role labelling (Host/Guest/Panelist).
- `llm_narrative_service.py` — Phase 4+5. Anthropic LLM reasoning + deterministic structured reasoner → `NarrativeFinding{narrative, target, claim, confidence, evidence[timestamp, speaker, text]}`.

**Modified:**
- `models/nc_transcript_segment.py` — added `speaker` column (Phase 3 storage).
- `database/migrations/versions/005_nc_transcript_speaker.py` — new migration.
- `pipeline/tasks/nc_tasks.py` — Phase 6. Wired diarization + narrative analysis after transcript ingestion; persists speaker-attributed segments and narrative findings (`analysis_metadata.narrative_findings`, `.targets`).
- `requirements.txt` — documented the 5 optional model deps + model ids.
- `tests/test_nc_narrative_intelligence.py` — new tests (4 passing).

---

## 2. Complete implementation — what each layer does

**Phase 1 (Telugu intelligence).** `normalize_concept()` maps any surface form
to a canonical concept. Verified: `మోసం`, `mosam`, `fake ra` → `deception`;
`collections fake` → `fake_collections`; `paid batch` → `paid_promotion`;
`industry politics` → `industry_politics`; clean text → no concept. The
MuRIL/IndicBERT encoder adds semantic recall on unseen paraphrases (anchor-cosine)
when weights are present.

**Phase 2 (target detection).** `detect_targets_and_claims()` returns
`Prabhas → fake_collections` for "Prabhas collections fake", and resolves
multiple targets ("Ram Charan flop and Prabhas mosam" → both). GLiNER provides
open-set entity typing when available; the alias dictionary guarantees known
Telugu public figures resolve without weights.

**Phase 3 (speaker ID).** `assign_speakers()` labels each segment by max temporal
overlap with diarization turns; single-speaker fallback otherwise. Verified:
two-turn overlap assigns SPEAKER_00 / SPEAKER_01 correctly.

**Phase 4+5 (LLM narrative + evidence).** `analyze()` returns findings binding
**narrative + target + claim + confidence + timestamped, speaker-attributed
evidence** — exactly the brief's target output:
```
[Flop Narrative]   target=Peddi    [08:31] (SPEAKER_00) "Peddi cinema flop avvabotundi"  conf=0.8
[Fake Collections] target=Prabhas  [02:14] (SPEAKER_00) "Prabhas collections fake ra"    conf=0.725
```
LLM path (Anthropic) used when `ANTHROPIC_API_KEY` is set; deterministic reasoner
otherwise. No narrative is emitted without a real detected concept (no fabrication).

**Phase 6 (real execution).** Integrated into the existing Celery
`process_video_nc` task — no isolated modules. Reuses Whisper ingestion, the
model registry, and the DB session; persists to `nc_transcript_segments` (with
speaker) and `nc_videos.analysis_metadata`.

---

## 3. Migration requirements
- `005_nc_transcript_speaker.py` adds `nc_transcript_segments.speaker`
  (`String(32)`, default `SPEAKER_00`). Run `alembic upgrade head`. Verified via
  SQLite create + roundtrip.

## 4. New dependencies (all optional; lexical/deterministic fallback if absent)
`transformers` (MuRIL `google/muril-base-cased`, IndicBERT `ai4bharat/indic-bert`),
`torch`, `gliner` (`urchade/gliner_multi`), `pyannote.audio`
(`pyannote/speaker-diarization-3.1`, needs HF token), `anthropic`
(`ANTHROPIC_API_KEY`, `NC_LLM_MODEL`).

## 5. Runtime requirements
- Deterministic layers: pure-Python, run anywhere (no GPU).
- Encoders/NER/diarization: `transformers`+`torch` (+`gliner`, `pyannote.audio`).
- LLM: `anthropic` SDK + API key + network.
- PyAnnote also needs a HuggingFace access token for the diarization model.

## 6. GPU requirements
- CPU works for MuRIL/IndicBERT/GLiNER (slower).
- **GPU strongly recommended** for PyAnnote diarization and for batch
  faster-whisper large-v3 (the upstream transcript step). The services call
  `model_registry.resolve_device()` and use CUDA when present.

## 7. Validation results
- ✅ **VERIFIED (deterministic, 4/4 backend tests + schema roundtrip):** concept
  normalization across Telugu/romanized/mixed; target+claim binding incl.
  multi-target; speaker overlap assignment; end-to-end narrative findings with
  timestamp+speaker+target+evidence+confidence; `speaker` column persistence.
- ✗ **NOT VERIFIED (no weights/GPU/network here):** transformer/GLiNER/PyAnnote/
  LLM inference quality, and the 50-channel / 500–1000-video real-data run
  (transcript-only discoveries, FP/FN, missed channels, narrative/target
  distribution). Instrument: `scripts/realworld/nc_validation_runner.ts` +
  the backend Celery pipeline on a GPU host. No synthetic numbers are reported.

## 8. Before vs After

| | Before | After |
| --- | --- | --- |
| Narrative output | Generic ("Mixed", "Performance criticism") from TF-IDF/DBSCAN clusters | Named narratives (Flop, Fake Collections, Deception, …) bound to a target |
| Target | Search keyword only | Per-sentence target detection (alias/GLiNER), multi-target |
| Claim | None | Explicit claim concept per finding |
| Speaker | None | Speaker-attributed segments (PyAnnote/overlap) |
| Evidence | Title-led, snippet only | `[mm:ss] (speaker) "spoken text"` + confidence |
| Telugu forms | Lexicon match | Concept normalization (Unicode/romanized/mixed → one concept) + encoder option |
| Storage | text only | `nc_transcript_segments.speaker` + `analysis_metadata.narrative_findings/targets` |

---

### Honesty note
Model inference (MuRIL/IndicBERT/GLiNER/PyAnnote/LLM) and real Telugu-data
validation are not executable in this environment. The code paths are real and
the deterministic reasoning is genuine and tested — it already produces the
target intelligence format end-to-end. Running the model paths needs weights, a
GPU, an HF token, and (for the LLM) an API key; running real validation also
needs YouTube API access. Those are deployment prerequisites, not stubs in the code.
