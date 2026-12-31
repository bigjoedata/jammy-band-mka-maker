"""Writing Jammy Band's `.mka` format.

This module is the whole point of the tool: `to_mka()` takes one audio file,
any number of Guitar Pro charts and an optional cover, and writes the single
Matroska file Jammy Band opens. Everything else in the package -- discovery, the
CLI, the GUI -- only decides what to hand it.

The format is specified in docs/mka-format.md. Two shapes are
legal; this writes the **mix** shape, one audio track titled `mix`, because an
ordinary MP3 has not been separated and separating it here would make
packaging a folder of music as expensive as the thing the format exists to
avoid. Jammy Band separates such a file on first open.
"""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .ffmpeg import ToolError, check_not_truncated, ffmpeg_path, probe, run, tags

FORMAT_VERSION = 2
TAG_PREFIX = "jammyband_"
MIX_TRACK = "mix"

GP_MIMETYPES = {
    ".gp3": "application/x-guitar-pro",
    ".gp4": "application/x-guitar-pro",
    ".gp5": "application/x-guitar-pro",
    ".gpx": "application/x-guitar-pro",
    ".gp": "application/x-guitar-pro",
}

COVER_MIMETYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}

# Lossy codecs Matroska carries natively and Jammy Band decodes without
# complaint, so a source in one of them is remuxed rather than re-encoded.
# Avoiding a second generation is worth more here than any size saving: the
# input is usually already an MP3 or an AAC rip, and re-encoding that to Opus
# codes the first encoder's artefacts as if they were music.
COPYABLE = {"mp3", "aac", "opus", "vorbis", "flac"}

# Lossless sources are re-encoded to FLAC instead of copied. That loses
# nothing either -- and a stream-copied WAV is ~10 MB/min of PCM in a
# container, against roughly half that for the same samples in FLAC, so
# copying costs the user disk in exchange for nothing at all.
LOSSLESS_SOURCES = {"pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le",
                    "pcm_s16be", "pcm_s24be", "alac"}

# Total bitrate for the single mix track, matching the sum of Jammy Band's
# per-stem allocation at each preset (docs/mka-format.md) so a file made here
# and a file Jammy Band saved sit at comparable sizes.
QUALITIES: dict[str, int | None] = {
    "source": -1,     # remux where possible, else encode at `_FALLBACK_KBPS`
    "compact": 256,
    "balanced": 384,
    "high": 512,
    "lossless": None,  # FLAC
}
DEFAULT_QUALITY = "source"
_FALLBACK_KBPS = 192


class PackageError(RuntimeError):
    """The inputs were wrong, or ffmpeg refused to package them."""


@dataclass
class SongMeta:
    title: str = ""
    artist: str = ""
    source: str = ""       # where the audio came from; a filename is fine
    part_index: int = 0    # which track of the chart Jammy Band should open


@dataclass
class Job:
    """One song's worth of input. `discover.py` builds these from folders."""
    audio: Path
    tabs: list[Path] = field(default_factory=list)
    cover: Path | None = None
    meta: SongMeta = field(default_factory=SongMeta)
    selected_tab: int = 0

    @property
    def name(self) -> str:
        if self.meta.artist and self.meta.title:
            return f"{self.meta.artist} - {self.meta.title}"
        return self.meta.title or self.audio.stem


def resolve_quality(quality: str) -> str:
    key = (quality or DEFAULT_QUALITY).strip().lower()
    if key not in QUALITIES:
        raise PackageError(
            f"unknown quality {quality!r}; choose one of {', '.join(QUALITIES)}")
    return key


def audio_codec(path: str | Path) -> str:
    """The codec of the file's first audio stream."""
    for stream in probe(path).get("streams", []):
        if stream.get("codec_type") == "audio":
            return str(stream.get("codec_name", ""))
    raise PackageError(f"{path} has no audio stream")


def source_tags(path: str | Path) -> SongMeta:
    """Title and artist from the file's own tags, where it has them.

    Never raises. This runs while *listing* a folder, once per file, and a
    single unreadable file there would end the whole batch before any of it
    was converted -- which is the opposite of what a batch tool is for. A file
    that cannot be probed still gets listed, and fails at conversion with a
    message naming it.
    """
    try:
        fmt = probe(path).get("format", {})
    except ToolError:
        return SongMeta(source=Path(path).name)
    t = tags(fmt)
    return SongMeta(
        title=t.get("title", ""),
        artist=t.get("artist", "") or t.get("album_artist", ""),
        source=Path(path).name,
    )


def to_mka(
    dest: str | Path,
    audio: str | Path,
    *,
    tabs: list[str | Path] | tuple[str | Path, ...] = (),
    cover: str | Path | None = None,
    meta: SongMeta | None = None,
    quality: str = DEFAULT_QUALITY,
    selected_tab: int = 0,
) -> Path:
    """Package one song as a Jammy Band `.mka` and return the path written.

    `audio` is anything ffmpeg can decode. `tabs` are Guitar Pro files, all of
    them embedded rather than only one: which arrangement suits a player is a
    matter of taste, and re-finding the others later is exactly the cost this
    format exists to avoid. `selected_tab` says which one Jammy Band opens first.

    `quality` is `source` (remux, no second lossy generation -- the default),
    `compact` / `balanced` / `high` (Opus), or `lossless` (FLAC).
    """
    dest = Path(dest)
    audio = Path(audio)
    tabs = [Path(p) for p in tabs]
    cover = Path(cover) if cover else None
    meta = meta or SongMeta()
    quality = resolve_quality(quality)

    if not audio.is_file():
        raise PackageError(f"audio file not found: {audio}")
    missing = [p for p in tabs if not p.is_file()]
    if missing:
        raise PackageError(f"tab file(s) not found: {missing}")
    if cover is not None and not cover.is_file():
        raise PackageError(f"cover image not found: {cover}")
    if tabs and not 0 <= selected_tab < len(tabs):
        raise PackageError(
            f"selected_tab {selected_tab} out of range for {len(tabs)} tabs")

    dest.parent.mkdir(parents=True, exist_ok=True)

    cmd = [ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-i", str(audio)]

    # Attachment order is stable and is what makes jammyband_selected_tab's index
    # meaningful, so the tabs are attached first and the cover last. Addressing
    # an attachment for -metadata uses stream type `t` -- `-metadata:s:t:N`,
    # never `-metadata:s:N`, which silently tags the wrong stream.
    attachments: list[tuple[Path, str]] = [
        (p, GP_MIMETYPES.get(p.suffix.lower(), "application/octet-stream"))
        for p in tabs
    ]
    if cover is not None:
        attachments.append(
            (cover, COVER_MIMETYPES.get(cover.suffix.lower(), "image/jpeg")))
    for i, (path, mimetype) in enumerate(attachments):
        cmd += [
            "-attach", str(path),
            f"-metadata:s:t:{i}", f"mimetype={mimetype}",
            f"-metadata:s:t:{i}", f"filename={path.name}",
        ]

    # Map the first audio stream only. Many MP3s carry their cover art as a
    # second (video) stream, and mapping it too would put a still image in an
    # audio-only container for no reason.
    cmd += ["-map", "0:a:0"]

    codec = audio_codec(audio)
    if quality == "lossless":
        cmd += ["-c:a", "flac"]
    elif quality == "source":
        if codec in COPYABLE:
            cmd += ["-c:a", "copy"]
        elif codec in LOSSLESS_SOURCES:
            cmd += ["-c:a", "flac"]
        else:
            # Something exotic (WMA, a video-only container's track). Nothing
            # can be preserved by copying it into Matroska, so encode.
            cmd += ["-c:a", "libopus", "-b:a", f"{_FALLBACK_KBPS}k"]
    else:
        cmd += ["-c:a", "libopus", "-b:a", f"{QUALITIES[quality]}k"]

    cmd += [
        "-metadata:s:a:0", f"title={MIX_TRACK}",
        "-metadata", f"title={meta.title}",
        "-metadata", f"artist={meta.artist}",
        "-metadata", f"{TAG_PREFIX}source={meta.source}",
        "-metadata", f"{TAG_PREFIX}stems={MIX_TRACK}",
        "-metadata", f"{TAG_PREFIX}part_index={meta.part_index}",
        "-metadata", f"{TAG_PREFIX}format_version={FORMAT_VERSION}",
        "-metadata", f"{TAG_PREFIX}lossless={1 if quality == 'lossless' else 0}",
        "-metadata", f"{TAG_PREFIX}quality={quality}",
    ]
    if tabs:
        cmd += [
            "-metadata", f"{TAG_PREFIX}selected_tab={selected_tab}",
            "-metadata", f"{TAG_PREFIX}tab_filename={tabs[selected_tab].name}",
        ]
    cmd += ["-f", "matroska"]

    # Write to a UNIQUE temp name beside the destination, then rename.
    #
    # Both halves matter, and both are in Jammy Band's spec because they were
    # learned by losing files. A temp name derived from the target --
    # "<target>.mka.tmp" -- is the same path for every write of the same song,
    # so two runs at once put two ffmpeg processes on one file and produce a
    # Matroska that reports a plausible duration from its header and then
    # fails inside it. And nothing is published without being read back:
    # verifying costs one header read and one seek, and it is the difference
    # between a bad mux being discarded and it becoming the copy the user has.
    fd, tmp_name = tempfile.mkstemp(
        dir=str(dest.parent), prefix=f".{dest.stem}.", suffix=".mka.tmp")
    os.close(fd)
    out_tmp = Path(tmp_name)
    try:
        result = run(cmd + ["-y", str(out_tmp)])
        if result.returncode != 0:
            raise PackageError(
                f"ffmpeg could not package {audio.name}: "
                f"{result.stderr.decode('utf-8', 'replace').strip()}")
        try:
            check_not_truncated(out_tmp)
        except ToolError as exc:
            raise PackageError(f"the file just written does not read back: {exc}")
        os.replace(out_tmp, dest)
    except BaseException:
        out_tmp.unlink(missing_ok=True)
        raise
    return dest


def convert(job: Job, dest: str | Path, *, quality: str = DEFAULT_QUALITY) -> Path:
    """`to_mka` for a discovered Job -- what the CLI and GUI both call."""
    return to_mka(
        dest, job.audio, tabs=job.tabs, cover=job.cover, meta=job.meta,
        quality=quality, selected_tab=job.selected_tab,
    )
