"""Locating and running ffmpeg, and reading back what it wrote.

The whole tool is a thin layer over ffmpeg on purpose: an .mka is an ordinary
Matroska file (see docs/mka-format.md), so there is no muxing to
hand-roll and nothing here needs numpy, soundfile, or a decoder of its own.
That keeps the GUI's dependency list at "Python, and ffmpeg on PATH".
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path


class ToolError(RuntimeError):
    """ffmpeg is missing, or refused to do what it was asked."""


def _find(name: str) -> str:
    found = shutil.which(name)
    if found:
        return found
    # Homebrew installs outside the PATH a GUI app inherits from launchd, so a
    # double-clicked GUI sees a PATH that a terminal session does not. Looking
    # in the usual places is the difference between the tool working and
    # "ffmpeg not found" from a machine where ffmpeg plainly is installed.
    for candidate in (f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}",
                      f"/usr/bin/{name}"):
        if Path(candidate).is_file():
            return candidate
    raise ToolError(
        f"{name} was not found. Install it with `brew install ffmpeg`, or put "
        f"it on PATH."
    )


def ffmpeg_path() -> str:
    return _find("ffmpeg")


def ffprobe_path() -> str:
    return _find("ffprobe")


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def probe(path: str | Path) -> dict:
    """Container metadata as ffprobe's JSON. Never decodes audio."""
    cmd = [
        ffprobe_path(), "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ]
    result = run(cmd)
    if result.returncode != 0:
        raise ToolError(
            f"ffprobe could not read {path}: "
            f"{result.stderr.decode('utf-8', 'replace').strip()}"
        )
    try:
        return json.loads(result.stdout.decode("utf-8", "replace"))
    except ValueError as exc:
        raise ToolError(f"ffprobe returned unreadable JSON for {path}: {exc}")


def check_not_truncated(path: str | Path) -> None:
    """Read a little from the far end of the file.

    Truncation is invisible to a header read: ffmpeg writes the header and the
    attachments up front, so a file cut to 30% of its length still reports its
    tracks, its attachments and a plausible duration, with ffprobe exiting 0
    and saying nothing. Seeking to the end and decoding a fraction of a second
    is what actually catches it, and costs about as much as the header read.
    """
    info = probe(path)
    duration = float(info.get("format", {}).get("duration", 0.0) or 0.0)
    if duration <= 0:
        raise ToolError(f"{path} reports no duration")
    seek = max(0.0, duration - 0.5)
    result = run([
        ffmpeg_path(), "-v", "error", "-ss", f"{seek:.3f}",
        "-i", str(path), "-map", "0:a:0", "-f", "s16le", "-",
    ])
    # ffmpeg 8 exits 0 on a file cut short, so what came out has to be asked for.
    if result.returncode != 0 or not result.stdout:
        raise ToolError(
            f"{path} is truncated or damaged near its end: "
            f"{result.stderr.decode('utf-8', 'replace').strip()}"
        )


def tags(section: dict) -> dict[str, str]:
    """Tags from an ffprobe stream/format object, keyed lowercase.

    Matroska upper-cases format-level tag names on the way out, so a reader
    that matches them case-sensitively finds nothing it wrote.
    """
    return {str(k).lower(): str(v) for k, v in (section.get("tags") or {}).items()}
