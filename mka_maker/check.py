"""Is this a well-formed Jammy Band .mka? What the format document asks for,
checked: `mka-maker --check song.mka`."""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

from .ffmpeg import ToolError, check_not_truncated, ffmpeg_path, probe, tags
from .separate import STEMS

PREFIXES = ("jammyband_", "buzzard_", "bassjam_")
SYNC = ("jammyband-sync.json", "buzzard-sync.json", "bassjam-sync.json")
CHARTS = (".gp", ".gpx", ".gp3", ".gp4", ".gp5", ".mid", ".midi", ".kar")


def check(path: str | Path) -> tuple[list[str], list[str]]:
    """(what is in it, what is wrong with it)."""
    try:
        info = probe(path)
        check_not_truncated(path)
    except ToolError as exc:
        return [], [str(exc)]
    facts, wrong = [], []
    meta, length = tags(info["format"]), float(info["format"].get("duration") or 0)
    mine = {k[len(p):]: v for p in PREFIXES for k, v in meta.items() if k.startswith(p)}
    facts.append(" - ".join(x for x in (meta.get("artist"), meta.get("title")) if x) + f"  ({int(length // 60)}:{int(length % 60):02d})")
    if not meta.get("title"):
        wrong.append("no title")
    if "format_version" not in mine:
        wrong.append("no jammyband_format_version tag")

    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    names = [tags(s).get("title", "") for s in audio]
    facts.append(f"audio: {', '.join(names)} ({audio[0]['codec_name'] if audio else 'none'})")
    if names != ["mix"] and sorted(names) != sorted(STEMS):
        wrong.append(f"audio tracks should be titled {', '.join(STEMS)}, or one track mix; found {names}")
    shape = "mix" if names == ["mix"] else "separated"
    if mine.get("stems") not in (None, shape):
        wrong.append(f"the stems tag says {mine['stems']}, but the tracks are {shape}")

    files = [s for s in info["streams"] if s["codec_type"] == "attachment"]
    named = [tags(s).get("filename", "") for s in files]
    charts = [n for n in named if n.lower().endswith(CHARTS)]
    facts.append("charts: " + (", ".join(charts) or "none"))
    if not charts:
        wrong.append("no chart attached")
    elif not 0 <= int(mine.get("selected_tab", 0)) < len(charts):
        wrong.append("jammyband_selected_tab points past the last chart")
    for i, name in enumerate(named):
        if name in SYNC:
            if i != len(named) - 1:
                wrong.append(f"{name} should be the last attachment")
            _timing(path, files[i]["index"], length, len(charts), facts, wrong)
            break
    else:
        facts.append("timing: none (the player works it out on opening)")
    return facts, wrong


def _timing(path, index: int, length: float, charts: int, facts: list[str], wrong: list[str]) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "sync.json"
        # ffmpeg exits non-zero here for want of an output, having written the file.
        subprocess.run([ffmpeg_path(), "-v", "error", f"-dump_attachment:{index}", str(out), "-i", str(path)], capture_output=True)
        try:
            sync = json.loads(out.read_text("utf-8"))
            bars, parts = sync["bars"], sync["parts"]
            starts, ends = [b[0] for b in bars], [b[1] for b in bars]
            notes = [(p, n) for p in parts for n in p["notes"]]
        except (OSError, ValueError, KeyError, IndexError, TypeError) as exc:
            wrong.append(f"the timing can't be read: {exc!r}")
            return
    lyrics = sync.get("lyrics") or []
    facts.append(f"timing: {len(bars)} bars, {len(parts)} parts" + (f", {len(lyrics)} lines of words" if lyrics else "")
                 + (" (a best guess)" if sync.get("approximate") else ""))
    if not bars:
        wrong.append("the timing has no bars")
    if any(b < a for a, b in zip(starts, starts[1:])) or any(e <= s for s, e in zip(starts, ends)):
        wrong.append("the timing's bars are out of order")
    if bars and (starts[0] < -0.5 or starts[-1] > length + 0.5):
        wrong.append("the timing runs past the recording")
    if not 0 <= sync.get("tab_index", 0) < max(1, charts):
        wrong.append("the timing is for a chart that isn't there")
    if any(not 0 <= n[2] < len(p["tuning"]) or n[1] < n[0] for p, n in notes):
        wrong.append("the timing has notes that can't be played")
