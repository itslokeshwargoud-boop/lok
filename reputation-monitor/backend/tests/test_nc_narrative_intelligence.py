"""Tests for the Phase 1-5 narrative intelligence layers (deterministic paths).

These verify the model-OPTIONAL services produce correct results via their
deterministic fallbacks (transformer/LLM/PyAnnote weights are absent in CI). No
fabricated values: concept/target/confidence all derive from real computation.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from modules.nc.telugu_concept_service import TeluguConceptService
from modules.nc.ner_service import NERService
from modules.nc.diarization_service import DiarizationService, SpeakerTurn
from modules.nc.llm_narrative_service import LLMNarrativeService


def test_concept_normalization_telugu_romanized_mixed():
    cs = TeluguConceptService.get_instance()
    # Telugu Unicode, romanized, and mixed forms map to the SAME concept.
    assert cs.normalize_concept("మోసం").concept == "deception"
    assert cs.normalize_concept("mosam").concept == "deception"
    assert cs.normalize_concept("fake ra").concept == "deception"
    assert cs.normalize_concept("collections fake").concept == "fake_collections"
    assert cs.normalize_concept("paid batch").concept == "paid_promotion"
    assert cs.normalize_concept("industry politics").concept == "industry_politics"
    assert cs.normalize_concept("Peddi cinema flop avvabotundi").concept == "flop"
    # clean text -> no concept
    assert cs.normalize_concept("great movie loved the songs").concept is None


def test_ner_target_and_claim_binding():
    ner = NERService.get_instance()
    claims = ner.detect_targets_and_claims("Prabhas collections fake ra")
    assert any(c.target == "Prabhas" and c.claim_concept == "fake_collections" for c in claims)
    # multi-target
    multi = ner.detect_targets_and_claims("Ram Charan flop and Prabhas mosam")
    targets = {c.target for c in multi}
    assert "Ram Charan" in targets and "Prabhas" in targets


def test_speaker_assignment_overlap():
    segs = [
        {"start": 130.0, "end": 140.0, "text": "a"},
        {"start": 290.0, "end": 300.0, "text": "b"},
    ]
    turns = [SpeakerTurn(120, 160, "SPEAKER_00"), SpeakerTurn(280, 305, "SPEAKER_01")]
    out = DiarizationService.assign_speakers(segs, turns)
    assert out[0]["speaker"] == "SPEAKER_00"
    assert out[1]["speaker"] == "SPEAKER_01"
    # no turns -> single speaker
    single = DiarizationService.assign_speakers([{"start": 1, "end": 2, "text": "x"}], [])
    assert single[0]["speaker"] == "SPEAKER_00"


def test_narrative_findings_end_to_end():
    segs = DiarizationService.assign_speakers(
        [
            {"start": 134.0, "end": 140.0, "text": "Prabhas collections fake ra"},
            {"start": 511.0, "end": 516.0, "text": "Peddi cinema flop avvabotundi"},
        ],
        [SpeakerTurn(120, 160, "SPEAKER_00"), SpeakerTurn(500, 520, "SPEAKER_00")],
    )
    findings = LLMNarrativeService.get_instance().analyze(segs)
    assert findings, "expected at least one narrative finding"
    # Every finding carries target + narrative + timestamped speaker-attributed evidence.
    for f in findings:
        assert f.narrative and f.target
        assert f.evidence and all(e.speaker for e in f.evidence)
        assert 0.0 < f.confidence <= 1.0
    targets = {f.target for f in findings}
    assert "Prabhas" in targets or "Peddi" in targets
    # A flop finding for Peddi exists with its exact spoken evidence + timestamp.
    flop = [f for f in findings if f.narrative_concept == "flop"]
    assert flop and flop[0].evidence[0].timestamp == 511.0
