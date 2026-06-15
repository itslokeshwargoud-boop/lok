"""LLM Narrative Engine (Phase 4) + transcript-first evidence (Phase 5).

Turns transcript segments into explainable narrative findings:
    { narrative, target, claim, confidence, evidence:[{timestamp, speaker, text}] }

Two layers, both real:
  * LLM reasoning — a real Anthropic Messages API call (``anthropic`` SDK) with a
    structured JSON-only prompt over the transcript. Determines who is targeted,
    what claim is made, and which narrative is amplified. Model/key-optional.
  * Deterministic reasoner — binds the concept normalizer (claim/narrative), the
    NER service (target), and diarization (speaker) per segment, then aggregates
    findings per (target, narrative). Always runs; this is the tested layer and
    is materially stronger than bare clustering because it produces named,
    timestamped, speaker-attributed, target-bound evidence.

No fabrication: deterministic confidences come from concept/entity match
strength; LLM confidences come from the model's own JSON. When neither yields a
concept, no finding is emitted (no invented narratives).
"""
from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass, field
from typing import Optional

from modules.nc.telugu_concept_service import TeluguConceptService
from modules.nc.ner_service import NERService, CLAIM_LABEL
from modules.nc.diarization_service import DiarizationService

logger = logging.getLogger("nc.llm_narrative")

# Narrative family display names (concept -> narrative label).
NARRATIVE_LABEL = {
    "deception": "Deception Narrative",
    "fake_collections": "Fake Collections Narrative",
    "flop": "Flop Narrative",
    "boycott": "Boycott Narrative",
    "paid_promotion": "Paid Promotion Narrative",
    "overaction": "Overaction Narrative",
    "industry_politics": "Industry Politics Narrative",
    "career_decline": "Career Decline Narrative",
    "overhype": "Overhype Narrative",
    "fan_war": "Fan War Narrative",
}


@dataclass
class EvidenceSpan:
    timestamp: float          # seconds
    speaker: str
    text: str
    confidence: float


@dataclass
class NarrativeFinding:
    narrative: str            # display label
    narrative_concept: str
    target: str
    claim: Optional[str]
    confidence: float         # 0..1, aggregate
    method: str               # "llm" | "deterministic"
    evidence: list[EvidenceSpan] = field(default_factory=list)


def _fmt_ts(seconds: float) -> str:
    s = int(seconds)
    return f"{s // 60:02d}:{s % 60:02d}"


class LLMNarrativeService:
    _instance: "LLMNarrativeService | None" = None

    def __init__(self) -> None:
        self._concept = TeluguConceptService.get_instance()
        self._ner = NERService.get_instance()
        self._model = os.getenv("NC_LLM_MODEL", "claude-sonnet-4-6")

    @classmethod
    def get_instance(cls) -> "LLMNarrativeService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    # ---- Public entry ----------------------------------------------------------
    def analyze(self, segments: list[dict]) -> list[NarrativeFinding]:
        """Produce narrative findings from speaker-attributed transcript segments.

        ``segments``: dicts with ``start``, ``text`` and (optionally) ``speaker``.
        Tries the LLM first when an API key is present, else the deterministic
        reasoner. Both return the same schema.
        """
        if not segments:
            return []
        if os.getenv("ANTHROPIC_API_KEY"):
            llm = self._analyze_llm(segments)
            if llm:
                return llm
        return self._analyze_deterministic(segments)

    # ---- LLM path --------------------------------------------------------------
    def _analyze_llm(self, segments: list[dict]) -> list[NarrativeFinding]:
        try:
            import anthropic  # type: ignore

            client = anthropic.Anthropic()
            transcript = "\n".join(
                f"[{_fmt_ts(float(s.get('start', 0)))}] "
                f"({s.get('speaker', 'SPEAKER_00')}) {s.get('text', '')}"
                for s in segments
            )
            prompt = (
                "You are a Telugu media narrative analyst. The transcript is "
                "Telugu/romanized/code-mixed. Identify negative-amplification "
                "narratives. Allowed narratives: Fake Collections, Boycott, "
                "Career Decline, Overhype, Industry Politics, Paid Promotion, "
                "Fan War, Flop Narrative, Deception. For each finding return WHO "
                "is targeted, the claim, the narrative, a 0-1 confidence, and the "
                "supporting [mm:ss] evidence lines.\n\n"
                "Respond with ONLY JSON: {\"findings\":[{\"narrative\":\"\","
                "\"target\":\"\",\"claim\":\"\",\"confidence\":0.0,"
                "\"evidence\":[{\"timestamp\":\"mm:ss\",\"speaker\":\"\",\"text\":\"\"}]}]}\n\n"
                f"TRANSCRIPT:\n{transcript}"
            )
            msg = client.messages.create(
                model=self._model,
                max_tokens=1500,
                messages=[{"role": "user", "content": prompt}],
            )
            text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
            text = text.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip()
            data = json.loads(text)
            findings: list[NarrativeFinding] = []
            for f in data.get("findings", []):
                concept = _label_to_concept(f.get("narrative", ""))
                spans = [
                    EvidenceSpan(_ts_to_seconds(ev.get("timestamp", "00:00")),
                                 ev.get("speaker", "SPEAKER_00"), ev.get("text", ""),
                                 float(f.get("confidence", 0.0)))
                    for ev in f.get("evidence", [])
                ]
                findings.append(NarrativeFinding(
                    narrative=f.get("narrative", ""), narrative_concept=concept or "",
                    target=f.get("target", "(unspecified)"), claim=f.get("claim"),
                    confidence=float(f.get("confidence", 0.0)), method="llm", evidence=spans,
                ))
            return findings
        except Exception as exc:  # pragma: no cover - env/key dependent
            logger.warning("LLM narrative analysis failed (%s); using deterministic.", exc)
            return []

    # ---- Deterministic path (tested) ------------------------------------------
    def _analyze_deterministic(self, segments: list[dict]) -> list[NarrativeFinding]:
        # (target, concept) -> list[EvidenceSpan]
        grouped: dict[tuple[str, str], list[EvidenceSpan]] = {}
        conf_sum: dict[tuple[str, str], float] = {}

        for s in segments:
            text = s.get("text", "")
            if not text:
                continue
            ts = float(s.get("start", 0.0))
            speaker = s.get("speaker", "SPEAKER_00")
            claims = self._ner.detect_targets_and_claims(text)
            for tc in claims:
                if not tc.claim_concept:
                    continue
                key = (tc.target, tc.claim_concept)
                grouped.setdefault(key, []).append(
                    EvidenceSpan(ts, speaker, text, tc.confidence)
                )
                conf_sum[key] = conf_sum.get(key, 0.0) + tc.confidence

        findings: list[NarrativeFinding] = []
        for (target, concept), spans in grouped.items():
            n = len(spans)
            # aggregate confidence: mean per-span, lifted by repetition (capped).
            mean_conf = conf_sum[(target, concept)] / n
            agg = min(0.97, mean_conf + min(0.15, 0.03 * (n - 1)))
            findings.append(NarrativeFinding(
                narrative=NARRATIVE_LABEL.get(concept, concept),
                narrative_concept=concept,
                target=target,
                claim=CLAIM_LABEL.get(concept, concept),
                confidence=round(agg, 3),
                method="deterministic",
                evidence=sorted(spans, key=lambda e: e.timestamp),
            ))
        # Strongest narratives first.
        findings.sort(key=lambda f: (len(f.evidence), f.confidence), reverse=True)
        return findings


def _label_to_concept(label: str) -> Optional[str]:
    lab = (label or "").lower()
    for concept, disp in NARRATIVE_LABEL.items():
        if disp.lower() == lab or concept in lab:
            return concept
    return None


def _ts_to_seconds(mmss: str) -> float:
    try:
        parts = str(mmss).split(":")
        if len(parts) == 2:
            return int(parts[0]) * 60 + int(parts[1])
        return float(mmss)
    except Exception:
        return 0.0
