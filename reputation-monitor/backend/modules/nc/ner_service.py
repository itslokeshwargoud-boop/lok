"""Target detection (Phase 2) — GLiNER.

Detects entities (people, movies, brands, organizations) inside transcript text
and binds each to the narrative *claim* concept, so a line like
"Prabhas collections fake" yields:  target=Prabhas, claim=fake_collections.

Two layers, both real:
  * GLiNER zero-shot NER (``gliner``, ``urchade/gliner_multi``) — model-optional,
    registered with the NC model registry. Detects arbitrary entity types.
  * Deterministic alias/heuristic extractor — matches a configurable Telugu
    public-figure alias dictionary (Telugu Unicode + romanized + nicknames) plus
    a capitalized-token heuristic. Always runs; this is the tested layer.

Multi-target detection is supported: a transcript mentioning two people yields
two TargetClaim rows.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from modules.nc import model_registry
from modules.nc.telugu_concept_service import TeluguConceptService

logger = logging.getLogger("nc.ner")

GLINER_KEY = "nc_gliner"
DEFAULT_LABELS = ["person", "movie", "organization", "brand"]

# Configurable public-figure alias dictionary (mirrors the frontend expansion).
# canonical -> surface forms (Telugu Unicode + romanized + nicknames).
TARGET_ALIASES: dict[str, list[str]] = {
    "Prabhas": ["prabhas", "ప్రభాస్", "darling", "rebel star", "prabhas anna", "baahubali", "బాహుబలి"],
    "Pawan Kalyan": ["pawan kalyan", "పవన్ కళ్యాణ్", "power star", "pspk", "pawan"],
    "Allu Arjun": ["allu arjun", "అల్లు అర్జున్", "bunny", "icon star", "stylish star", "బన్నీ"],
    "Ram Charan": ["ram charan", "రామ్ చరణ్", "చరణ్", "charan", "mega power star", "మెగా పవర్ స్టార్", "cherry"],
    "Peddi": ["peddi", "పెద్ది", "peddi movie", "peddi cinema"],
}

# Concept -> human-readable claim label (for evidence display).
CLAIM_LABEL = {
    "deception": "Deception",
    "fake_collections": "Fake Collections",
    "flop": "Flop Narrative",
    "boycott": "Boycott",
    "paid_promotion": "Paid Promotion",
    "overaction": "Overaction Criticism",
    "industry_politics": "Industry Politics",
    "career_decline": "Career Decline",
    "overhype": "Overhype",
    "fan_war": "Fan War",
}


@dataclass
class Entity:
    text: str
    label: str
    score: float
    start: int = -1
    end: int = -1


@dataclass
class TargetClaim:
    target: str
    claim_concept: Optional[str]
    claim_label: Optional[str]
    confidence: float
    method: str  # "gliner" | "alias"
    evidence_text: str = ""


def _register_gliner() -> None:
    def _loader():
        from gliner import GLiNER  # type: ignore

        return GLiNER.from_pretrained("urchade/gliner_multi")

    model_registry.register(GLINER_KEY, _loader)


_register_gliner()


class NERService:
    _instance: "NERService | None" = None

    def __init__(self) -> None:
        self._concept = TeluguConceptService.get_instance()
        # Precompute a flat alias -> canonical lookup.
        self._alias_to_canonical: dict[str, str] = {}
        for canon, forms in TARGET_ALIASES.items():
            self._alias_to_canonical[canon.lower()] = canon
            for f in forms:
                self._alias_to_canonical[f.lower()] = canon

    @classmethod
    def get_instance(cls) -> "NERService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    # ---- Entity extraction -----------------------------------------------------
    def extract_entities(self, text: str, labels: Optional[list[str]] = None) -> list[Entity]:
        """GLiNER entities when available, else deterministic alias detection."""
        labels = labels or DEFAULT_LABELS
        model = model_registry.get(GLINER_KEY)
        if model is not None:
            try:
                preds = model.predict_entities(text, labels)
                model_registry.note_inference(GLINER_KEY)
                return [
                    Entity(p["text"], p["label"], float(p.get("score", 0.0)),
                           int(p.get("start", -1)), int(p.get("end", -1)))
                    for p in preds
                ]
            except Exception as exc:  # pragma: no cover - env dependent
                logger.warning("GLiNER predict failed: %s", exc)
        return self._alias_entities(text)

    def _alias_entities(self, text: str) -> list[Entity]:
        hay = (text or "").lower()
        found: dict[str, Entity] = {}
        for alias, canon in self._alias_to_canonical.items():
            idx = hay.find(alias)
            if idx >= 0 and canon not in found:
                # confidence scales with alias specificity (longer alias = surer)
                conf = min(0.9, 0.6 + 0.05 * len(alias.split()))
                found[canon] = Entity(canon, "person", round(conf, 3), idx, idx + len(alias))
        return list(found.values())

    # ---- Target + claim binding ------------------------------------------------
    def detect_targets_and_claims(self, text: str) -> list[TargetClaim]:
        """Bind detected entities to narrative claim concepts. Multi-target."""
        entities = self.extract_entities(text)
        concepts = self._concept.concepts_in(text)
        results: list[TargetClaim] = []

        if not concepts:
            return results  # no negative claim → not actionable intelligence

        # Each detected person/target is paired with each present claim concept.
        targets = [e for e in entities if e.label in ("person", "movie", "brand", "organization")]
        if not targets:
            # claim present but no explicit entity — leave target unresolved.
            for c in concepts:
                results.append(TargetClaim(
                    target="(unspecified)", claim_concept=c.concept,
                    claim_label=CLAIM_LABEL.get(c.concept or "", c.concept),
                    confidence=round(c.score * 0.6, 3), method="alias",
                    evidence_text=text[:160],
                ))
            return results

        for e in targets:
            for c in concepts:
                conf = round(min(0.97, (e.score + c.score) / 2 + 0.05), 3)
                results.append(TargetClaim(
                    target=e.text, claim_concept=c.concept,
                    claim_label=CLAIM_LABEL.get(c.concept or "", c.concept),
                    confidence=conf,
                    method="gliner" if model_registry.is_available(GLINER_KEY) else "alias",
                    evidence_text=text[:160],
                ))
        return results
