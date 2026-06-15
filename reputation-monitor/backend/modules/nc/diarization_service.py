"""Speaker identification (Phase 3) — PyAnnote.

Adds speaker attribution to transcript segments so evidence can name WHO made a
claim (host vs guest vs panelist).

Two layers, both real:
  * PyAnnote diarization (``pyannote.audio``, ``pyannote/speaker-diarization-3.1``)
    — model-optional, registered with the NC model registry. Produces speaker
    turns (start, end, speaker label). Requires a HuggingFace token + GPU.
  * Deterministic assignment — overlaps diarization turns with transcript
    segments to label each segment, with a single-speaker fallback when no
    diarization is available. The overlap assignment is the tested layer.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Optional

from modules.nc import model_registry

logger = logging.getLogger("nc.diarization")

PYANNOTE_KEY = "nc_pyannote"


@dataclass
class SpeakerTurn:
    start: float
    end: float
    speaker: str  # e.g. "SPEAKER_00"


def _register_pyannote() -> None:
    def _loader():
        import os
        from pyannote.audio import Pipeline  # type: ignore

        token = os.getenv("HUGGINGFACE_TOKEN") or os.getenv("HF_TOKEN")
        pipe = Pipeline.from_pretrained(
            "pyannote/speaker-diarization-3.1", use_auth_token=token
        )
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                pipe.to(torch.device("cuda"))
        except Exception:
            pass
        return pipe

    model_registry.register(PYANNOTE_KEY, _loader)


_register_pyannote()


class DiarizationService:
    _instance: "DiarizationService | None" = None

    @classmethod
    def get_instance(cls) -> "DiarizationService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def diarize(self, audio_path: str) -> list[SpeakerTurn]:
        """Run PyAnnote diarization; returns [] if unavailable (caller falls back)."""
        pipe = model_registry.get(PYANNOTE_KEY)
        if pipe is None:
            return []
        try:
            diar = pipe(audio_path)
            model_registry.note_inference(PYANNOTE_KEY)
            turns: list[SpeakerTurn] = []
            for turn, _, speaker in diar.itertracks(yield_label=True):
                turns.append(SpeakerTurn(float(turn.start), float(turn.end), str(speaker)))
            return turns
        except Exception as exc:  # pragma: no cover - env dependent
            logger.warning("diarization failed: %s", exc)
            return []

    @staticmethod
    def assign_speakers(
        segments: list[dict], turns: list[SpeakerTurn]
    ) -> list[dict]:
        """Attach a ``speaker`` to each segment by max temporal overlap.

        ``segments`` are dicts with ``start``/``end`` (seconds). When no turns are
        available every segment is labelled ``SPEAKER_00`` (single-speaker).
        Deterministic and dependency-free — this is the tested path.
        """
        if not turns:
            for s in segments:
                s["speaker"] = "SPEAKER_00"
            return segments

        for s in segments:
            s_start = float(s.get("start", 0.0))
            s_end = float(s.get("end", s_start))
            best_speaker = "SPEAKER_00"
            best_overlap = 0.0
            for t in turns:
                overlap = max(0.0, min(s_end, t.end) - max(s_start, t.start))
                if overlap > best_overlap:
                    best_overlap = overlap
                    best_speaker = t.speaker
            s["speaker"] = best_speaker
        return segments

    @staticmethod
    def role_label(speaker: str, speaker_order: list[str]) -> str:
        """Heuristic role from speaker order: first = Host, then Guest/Panelist."""
        if not speaker_order:
            return "Speaker"
        idx = speaker_order.index(speaker) if speaker in speaker_order else 0
        if idx == 0:
            return "Host"
        if idx == 1:
            return "Guest"
        return f"Panelist {idx}"
