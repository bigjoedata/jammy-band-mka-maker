"""Splitting a recording into drums, bass, other and vocals.

Demucs (htdemucs) on whatever the machine has: an NVIDIA card through CUDA, an
AMD one through ROCm (which PyTorch also calls "cuda"), an Apple chip through
Metal, or the processor. PyTorch and Demucs are only needed here, so everything
else works without them.
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import threading
from pathlib import Path

from .ffmpeg import ToolError, ffmpeg_path

STEMS = ("drums", "bass", "other", "vocals")
RATE = 44100
MODEL = os.environ.get("MKA_MAKER_MODEL", "htdemucs")

# Bits go where they are heard: see docs/mka-format.md.
QUALITY = {
    "compact": {"bass": 32, "vocals": 48, "drums": 88, "other": 88},
    "balanced": {"bass": 48, "vocals": 64, "drums": 136, "other": 136},
    "high": {"bass": 56, "vocals": 80, "drums": 188, "other": 188},
    "lossless": None,  # FLAC
}

_lock = threading.Lock()
_model = None


def available() -> bool:
    return all(importlib.util.find_spec(m) for m in ("torch", "demucs"))


def device() -> str:
    """"cuda", "mps" or "cpu"; MKA_MAKER_DEVICE overrides it."""
    import torch
    asked = os.environ.get("MKA_MAKER_DEVICE", "").strip()
    if asked:
        return asked
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def describe() -> str:
    """The same for people: which hardware will do the work."""
    if not available():
        return ""
    import torch
    kind = device()
    if kind.startswith("cuda"):
        return f"{torch.cuda.get_device_name()} ({'ROCm' if torch.version.hip else 'CUDA'})"
    return {"mps": "Apple GPU (Metal)", "cpu": "processor only"}.get(kind, kind)


def decode(path: str | Path):
    """Any audio file as a (frames, 2) float32 array."""
    import numpy as np
    out = subprocess.run([ffmpeg_path(), "-v", "error", "-i", str(path), "-map", "0:a:0",
                          "-f", "f32le", "-ac", "2", "-ar", str(RATE), "-"], capture_output=True)
    audio = np.frombuffer(out.stdout, dtype=np.float32).reshape(-1, 2)
    if out.returncode or not len(audio):
        raise ToolError("That recording couldn't be read. " + out.stderr.decode("utf-8", "replace").strip()[-200:])
    return audio


def separate(audio, progress=lambda done: None) -> dict:
    """{stem: (frames, 2) float32}. One song at a time: the model fills a small card."""
    global _model
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    with _lock:
        where = device()
        if _model is None:
            _model = get_model(MODEL).eval()
        mix = torch.from_numpy(audio.T.copy())
        level = mix.mean(0)
        mean, spread = level.mean(), level.std() + 1e-8

        def heard(state: dict) -> None:
            if state.get("state") != "end":
                return
            # Each model in a set, one pass over the song apiece.
            through = min(1.0, state["segment_offset"] / max(1, state["audio_length"]))
            progress((state["model_idx_in_bag"] + through) / state["models"])

        with torch.no_grad():
            out = apply_model(_model, ((mix - mean) / spread)[None], device=where, shifts=1,
                              split=True, overlap=0.25, callback=heard, callback_arg={"audio_length": mix.shape[1]})[0]
        out = (out * spread + mean).cpu().numpy()
        if where.startswith("cuda"):
            torch.cuda.empty_cache()
    return {name: out[i].T for i, name in enumerate(_model.sources)}


def encode(audio, path: Path, kbps: int | None) -> Path:
    """Write Opus at `kbps`, or FLAC for None."""
    codec = ["-c:a", "flac", "-sample_fmt", "s16"] if kbps is None else ["-c:a", "libopus", "-b:a", f"{kbps}k"]
    out = subprocess.run([ffmpeg_path(), "-v", "error", "-y", "-f", "f32le", "-ar", str(RATE), "-ac", "2", "-i", "-",
                          *codec, str(path)], input=audio.astype("float32").tobytes(), capture_output=True)
    if out.returncode:
        raise ToolError(out.stderr.decode("utf-8", "replace").strip())
    return path
