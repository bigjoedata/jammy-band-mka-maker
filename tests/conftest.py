from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from mka_maker.ffmpeg import ffmpeg_path


@pytest.fixture(scope="session")
def tone_factory(tmp_path_factory):
    """Makes small real audio files, so the tests exercise real ffmpeg.

    Synthesised rather than checked in: the sample material in `music/` is
    commercial and is gitignored, so the test suite has to stand on its own
    for anyone who clones this.
    """
    root = tmp_path_factory.mktemp("tones")

    def make(name: str, seconds: float = 2.0, freq: int = 220) -> Path:
        path = root / name
        if path.exists():
            return path
        subprocess.run([
            ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"sine=frequency={freq}:duration={seconds}",
            "-ac", "2", "-ar", "44100", str(path),
        ], check=True)
        return path

    return make


@pytest.fixture
def tab_file(tmp_path) -> Path:
    """A stand-in Guitar Pro file. The packager never parses a chart -- it
    embeds the bytes -- so the contents only have to survive the round trip."""
    path = tmp_path / "Artist - Song.gp5"
    path.write_bytes(bytes(range(256)) * 40)
    return path


@pytest.fixture
def cover_file(tmp_path) -> Path:
    path = tmp_path / "cover.png"
    subprocess.run([
        ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-frames:v", "1",
        str(path),
    ], check=True)
    return path
