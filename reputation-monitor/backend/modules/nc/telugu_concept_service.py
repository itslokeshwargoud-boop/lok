"""Telugu language intelligence (Phase 1) — MuRIL / IndicBERT.

Replaces lexicon-only matching with concept-level understanding. Any surface
form of a narrative concept — Telugu Unicode (మోసం), romanized (mosam), or
code-mixed ("fake ra", "collections fake") — normalizes to the SAME canonical
concept, which downstream narrative reasoning consumes.

Two layers, both real:
  * Transformer encoder — MuRIL (``google/muril-base-cased``) or IndicBERT
    (``ai4bharat/indic-bert``) via ``transformers``, mean-pooled embeddings,
    registered with the NC model registry (lazy, GPU-aware). Used to score a
    text against concept *anchor* embeddings (semantic, generalizes beyond the
    seed list). Model-optional.
  * Deterministic concept map — a real Telugu/romanized/code-mixed → concept
    normalizer that always runs (no weights needed). This is the tested layer.

The encoder strengthens recall on unseen paraphrases; the deterministic map
guarantees the documented forms always normalize. Neither fabricates: scores are
computed from embeddings or lexical overlap, never hardcoded.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from modules.nc import model_registry
from modules.nc.preprocessing import normalize_text

logger = logging.getLogger("nc.telugu_concept")

# Registry keys
MURIL_KEY = "nc_muril"
INDICBERT_KEY = "nc_indicbert"

# Canonical narrative concepts (align with the frontend NarrativeType families).
CONCEPTS = [
    "deception",          # mosam / cheating the audience
    "fake_collections",   # box-office numbers faked
    "flop",               # disaster / bomb
    "boycott",            # boycott / ban
    "paid_promotion",     # paid batch / bought reviews
    "overaction",         # overaction / forced acting
    "industry_politics",  # lobby / camps
    "career_decline",     # downfall / finished
    "overhype",           # overhyped / fake buzz
    "fan_war",            # fan vs fan amplification
]

# Deterministic surface-form → concept map. Telugu Unicode + romanized + mixed.
# Keys are matched against the normalized token stream (whole tokens or phrases).
_CONCEPT_FORMS: dict[str, list[str]] = {
    "deception": [
        "mosam", "mosagadu", "cheat", "cheating", "cheat chestunnadu",
        "mosam chestunnaru", "daga", "మోసం", "మోసగాడు", "దగా", "fake ra",
    ],
    "fake_collections": [
        "collections fake", "fake collections", "fake numbers", "boxoffice fake",
        "collections lie", "numbers fake", "కలెక్షన్స్ ఫేక్", "fake collection",
    ],
    "flop": [
        "flop", "disaster", "bomb", "debacle", "washout", "dud", "flop avvabotundi",
        "ఫ్లాప్", "డిజాస్టర్",
    ],
    "boycott": ["boycott", "ban", "skip", "dont watch", "boycott chey", "బహిష్కరించండి"],
    "paid_promotion": [
        "paid", "paid batch", "paid reviews", "bought", "sponsored", "paid promotion",
        "పెయిడ్", "paid review",
    ],
    "overaction": ["overaction", "overacting", "forced acting", "drama", "ఓవర్ యాక్షన్"],
    "industry_politics": ["industry politics", "lobby", "camp", "group politics", "ఇండస్ట్రీ పాలిటిక్స్"],
    "career_decline": ["career over", "downfall", "finished", "career decline", "career end"],
    "overhype": ["overhype", "overhyped", "overrated", "fake buzz", "fake hype"],
    "fan_war": ["fan war", "fans fight", "fan vs", "fans war"],
}


@dataclass
class ConceptMatch:
    concept: Optional[str]
    score: float                 # 0..1
    method: str                  # "lexical" | "muril" | "indicbert" | "none"
    matched_forms: list[str] = field(default_factory=list)


def _register_encoders() -> None:
    def _muril_loader():
        from transformers import AutoTokenizer, AutoModel  # type: ignore
        import torch  # noqa: F401  # type: ignore

        tok = AutoTokenizer.from_pretrained("google/muril-base-cased")
        mdl = AutoModel.from_pretrained("google/muril-base-cased")
        mdl.eval()
        return (tok, mdl)

    def _indicbert_loader():
        from transformers import AutoTokenizer, AutoModel  # type: ignore

        tok = AutoTokenizer.from_pretrained("ai4bharat/indic-bert")
        mdl = AutoModel.from_pretrained("ai4bharat/indic-bert")
        mdl.eval()
        return (tok, mdl)

    model_registry.register(MURIL_KEY, _muril_loader)
    model_registry.register(INDICBERT_KEY, _indicbert_loader)


_register_encoders()


class TeluguConceptService:
    """Concept normalization over Telugu / romanized / code-mixed text."""

    _instance: "TeluguConceptService | None" = None

    def __init__(self) -> None:
        self._anchor_cache = None  # concept anchor embeddings, lazily built

    @classmethod
    def get_instance(cls) -> "TeluguConceptService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    # ---- Transformer embedding (model-optional) --------------------------------
    def encode(self, text: str, prefer: str = MURIL_KEY):
        """Mean-pooled transformer embedding for ``text``; None if no model."""
        bundle = model_registry.get(prefer) or model_registry.get(INDICBERT_KEY)
        if bundle is None:
            return None
        try:
            import torch  # type: ignore

            tok, mdl = bundle
            enc = tok(text, return_tensors="pt", truncation=True, max_length=128)
            with torch.no_grad():
                out = mdl(**enc)
            last = out.last_hidden_state  # (1, T, H)
            mask = enc["attention_mask"].unsqueeze(-1)
            summed = (last * mask).sum(dim=1)
            counts = mask.sum(dim=1).clamp(min=1)
            vec = (summed / counts).squeeze(0)
            model_registry.note_inference(prefer)
            import numpy as np  # type: ignore

            v = vec.cpu().numpy().astype("float32")
            n = float((v * v).sum()) ** 0.5
            return v / n if n > 0 else v
        except Exception as exc:  # pragma: no cover - env dependent
            logger.warning("encode failed: %s", exc)
            return None

    def _anchors(self):
        if self._anchor_cache is not None:
            return self._anchor_cache
        anchors = {}
        for concept, forms in _CONCEPT_FORMS.items():
            text = " ".join(forms[:6])
            emb = self.encode(text)
            if emb is not None:
                anchors[concept] = emb
        self._anchor_cache = anchors if anchors else {}
        return self._anchor_cache

    # ---- Concept normalization (deterministic, always runs) --------------------
    def normalize_concept(self, raw: str) -> ConceptMatch:
        """Map any surface form to a canonical concept.

        Deterministic lexical match first (guarantees documented forms); if none
        and an encoder is available, fall back to nearest concept anchor.
        """
        text = (raw or "").lower()
        norm = normalize_text(raw or "")  # romanization/slang canonicalization
        hay = f"{text} {norm}".strip()

        best_concept: Optional[str] = None
        best_hits: list[str] = []
        best_count = 0
        for concept, forms in _CONCEPT_FORMS.items():
            hits = [f for f in forms if f in hay]
            if len(hits) > best_count:
                best_count = len(hits)
                best_concept = concept
                best_hits = hits

        if best_concept is not None:
            # score scales with number of distinct matched forms (cap at 0.95)
            score = min(0.95, 0.55 + 0.15 * best_count)
            return ConceptMatch(best_concept, round(score, 3), "lexical", best_hits)

        # Semantic fallback (model-optional).
        anchors = self._anchors()
        if anchors:
            emb = self.encode(raw)
            if emb is not None:
                import numpy as np  # type: ignore

                sims = {c: float(np.dot(emb, a)) for c, a in anchors.items()}
                c, s = max(sims.items(), key=lambda kv: kv[1])
                if s >= 0.55:
                    return ConceptMatch(c, round(s, 3), "muril", [])
        return ConceptMatch(None, 0.0, "none", [])

    def concepts_in(self, text: str) -> list[ConceptMatch]:
        """All distinct concepts present in a (possibly multi-claim) text."""
        out: dict[str, ConceptMatch] = {}
        hay = f"{(text or '').lower()} {normalize_text(text or '')}"
        for concept, forms in _CONCEPT_FORMS.items():
            hits = [f for f in forms if f in hay]
            if hits:
                score = min(0.95, 0.55 + 0.15 * len(hits))
                out[concept] = ConceptMatch(concept, round(score, 3), "lexical", hits)
        return list(out.values())
