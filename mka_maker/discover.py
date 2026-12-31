"""Turning a folder of music into a list of packaging jobs.

The layout this expects is the one people already have: one folder per song,
holding the audio, whatever Guitar Pro charts go with it, and optionally a
cover image.

    Steely Dan - Peg/
        Steely Dan - Peg.mp3
        Steely Dan - Peg.gp4
        cover.jpg

Nothing here is required to match that exactly. A folder with several audio
files yields several jobs; a loose file with no folder around it is a job with
no tab. The rules are deliberately loose because the alternative -- refusing
to convert anything whose naming is not perfect -- makes a batch tool useless
on a real library.
"""

from __future__ import annotations

import re
from pathlib import Path

from .mka import Job, SongMeta, source_tags

AUDIO_SUFFIXES = {
    ".mp3", ".flac", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".wav",
    ".aiff", ".aif", ".wma", ".alac", ".mp4",
}
TAB_SUFFIXES = {".gp3", ".gp4", ".gp5", ".gpx", ".gp"}
COVER_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}

# Checked in order, so an explicit cover.jpg beats a stray screenshot.
COVER_NAMES = ("cover", "folder", "front", "album", "artwork", "albumart")


def is_audio(path: Path) -> bool:
    return path.suffix.lower() in AUDIO_SUFFIXES


def _split_artist_title(stem: str) -> tuple[str, str]:
    """"Artist - Title" -> ("Artist", "Title").

    Split on the *first* " - " only: "Steely Dan - Don't Take Me Alive" has no
    second separator, but plenty of filenames do ("Artist - Title - Live"),
    and splitting on the last one makes the artist absorb most of the title.
    A leading track number is dropped -- "04 - Peg" is not by an artist
    called 04.
    """
    stem = re.sub(r"^\s*\d{1,3}\s*[-._)]\s*", "", stem.strip())
    parts = stem.split(" - ", 1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[0].strip(), parts[1].strip()
    return "", stem


def find_cover(folder: Path) -> Path | None:
    images = [p for p in sorted(folder.iterdir())
              if p.is_file() and p.suffix.lower() in COVER_SUFFIXES]
    if not images:
        return None
    for name in COVER_NAMES:
        for image in images:
            if image.stem.lower() == name:
                return image
    # No conventional name: one image in a song folder is almost certainly the
    # cover, several are almost certainly scans of something and are skipped
    # rather than guessed at.
    return images[0] if len(images) == 1 else None


def _tabs_for(audio: Path, folder: Path) -> list[Path]:
    """Charts that belong to this audio file.

    When a folder holds one audio file, every chart in it is that song's --
    an archive often has several transcriptions of one song and Jammy Band
    embeds all of them. When a folder holds several songs, a chart goes with
    the audio file whose stem it shares, so a two-song folder does not give
    each song the other's chart.
    """
    tabs = sorted(p for p in folder.iterdir()
                  if p.is_file() and p.suffix.lower() in TAB_SUFFIXES)
    if not tabs:
        return []
    audio_files = [p for p in folder.iterdir() if p.is_file() and is_audio(p)]
    if len(audio_files) <= 1:
        return tabs
    matched = [p for p in tabs if p.stem.lower() == audio.stem.lower()]
    return matched or []


def job_for(audio: Path) -> Job:
    """One packaging job for one audio file, with whatever sits beside it.

    Metadata comes from the file's own tags first and its name second. Tags
    are the better source when present -- a filename has been renamed by
    whatever ripped or downloaded it -- but plenty of files carry none, and
    the sample material here is exactly that case.

    Falling back to the folder, the **artist** comes from it and the title
    does not. Both layouts in the wild put the artist on the folder, one per
    song ("Steely Dan - Peg/") and one per album ("Steely Dan - Aja/"), so
    reading it there is right either way. A title read from an album folder
    would name every track after the album.
    """
    audio = Path(audio)
    folder = audio.parent
    meta = source_tags(audio)
    if not (meta.title and meta.artist):
        artist, title = _split_artist_title(audio.stem)
        if not artist:
            # A bare "Peg.mp3" inside "Steely Dan - Peg/" still knows both:
            # the title it already has, the artist from the folder.
            artist, folder_title = _split_artist_title(folder.name)
            title = title or folder_title
        meta.title = meta.title or title
        meta.artist = meta.artist or artist
    meta.source = meta.source or audio.name
    return Job(audio=audio, tabs=_tabs_for(audio, folder),
               cover=find_cover(folder), meta=meta)


def find_jobs(root: str | Path, *, recursive: bool = True) -> list[Job]:
    """Every audio file under `root`, each with its tab and cover.

    `root` may also be a single audio file, so the CLI does not need a
    separate code path for "convert this one thing".
    """
    root = Path(root)
    if root.is_file():
        if not is_audio(root):
            return []
        return [job_for(root)]
    if not root.is_dir():
        return []
    pattern = "**/*" if recursive else "*"
    audio_files = sorted(p for p in root.glob(pattern) if p.is_file() and is_audio(p))
    return [job_for(p) for p in audio_files]


def output_name(job: Job) -> str:
    """The .mka filename for a job, safe on any filesystem."""
    name = job.name or job.audio.stem
    # "AC/DC" is a real artist and a real path separator.
    name = re.sub(r'[/\\:*?"<>|]', "_", name).strip(" .")
    return f"{name or 'song'}.mka"
