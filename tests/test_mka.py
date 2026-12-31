"""What a packaged file must be, checked against ffprobe rather than against
our own reader -- a bug shared by writer and reader would pass either way."""

from __future__ import annotations

import os
import subprocess
import threading
from pathlib import Path

import pytest

from mka_maker import discover
from mka_maker.ffmpeg import ffmpeg_path, probe, tags
from mka_maker.mka import MIX_TRACK, PackageError, SongMeta, to_mka


def audio_streams(path):
    return [s for s in probe(path)["streams"] if s.get("codec_type") == "audio"]


def attachments(path):
    return [s for s in probe(path)["streams"] if s.get("codec_type") == "attachment"]


def test_a_package_has_one_mix_track_and_says_so(tone_factory, tab_file, tmp_path):
    src = tone_factory("song.mp3")
    out = to_mka(tmp_path / "song.mka", src, tabs=[tab_file],
                 meta=SongMeta(title="Song", artist="Artist"))

    audio = audio_streams(out)
    assert len(audio) == 1
    assert tags(audio[0])["title"] == MIX_TRACK

    fmt = tags(probe(out)["format"])
    assert fmt["jammyband_stems"] == MIX_TRACK
    assert fmt["jammyband_format_version"] == "2"
    assert fmt["title"] == "Song"
    assert fmt["artist"] == "Artist"


def test_every_tab_is_embedded_byte_for_byte(tone_factory, tmp_path):
    """All of them, not just the chosen one: which arrangement suits a player
    is taste, and re-finding the others later is the cost the format avoids."""
    src = tone_factory("song.flac")
    tabs = []
    for i in range(3):
        path = tmp_path / f"take{i}.gp5"
        path.write_bytes(os.urandom(2000 + i))
        tabs.append(path)

    out = to_mka(tmp_path / "multi.mka", src, tabs=tabs, selected_tab=2)
    assert len(attachments(out)) == 3

    dumped = [tmp_path / f"out{i}.bin" for i in range(3)]
    cmd = [ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error"]
    for stream, target in zip(attachments(out), dumped):
        cmd += [f"-dump_attachment:{stream['index']}", str(target)]
    cmd += ["-i", str(out), "-f", "null", "-"]
    subprocess.run(cmd, capture_output=True)

    for original, extracted in zip(tabs, dumped):
        assert extracted.read_bytes() == original.read_bytes()

    fmt = tags(probe(out)["format"])
    assert fmt["jammyband_selected_tab"] == "2"
    assert fmt["jammyband_tab_filename"] == "take2.gp5"


def test_the_source_stream_is_kept_rather_than_re_encoded(tone_factory, tab_file, tmp_path):
    """The input is usually already lossy. Re-encoding an MP3 to Opus codes
    the first encoder's artefacts as if they were music, for no gain."""
    src = tone_factory("keep.mp3")
    out = to_mka(tmp_path / "keep.mka", src, tabs=[tab_file], quality="source")
    assert audio_streams(out)[0]["codec_name"] == "mp3"


def test_a_lossless_source_becomes_flac_rather_than_a_copy(
        tone_factory, tab_file, tmp_path):
    """Copying PCM loses nothing, but so does FLAC, at roughly half the size --
    so a stream copy here would cost the user disk in exchange for nothing."""
    src = tone_factory("big.wav")
    out = to_mka(tmp_path / "big.mka", src, tabs=[tab_file], quality="source")
    assert audio_streams(out)[0]["codec_name"] == "flac"
    assert out.stat().st_size < src.stat().st_size


def test_lossless_is_flac_and_the_presets_are_opus(tone_factory, tab_file, tmp_path):
    src = tone_factory("q.mp3")
    flac = to_mka(tmp_path / "a.mka", src, tabs=[tab_file], quality="lossless")
    assert audio_streams(flac)[0]["codec_name"] == "flac"
    assert tags(probe(flac)["format"])["jammyband_lossless"] == "1"

    opus = to_mka(tmp_path / "b.mka", src, tabs=[tab_file], quality="balanced")
    assert audio_streams(opus)[0]["codec_name"] == "opus"
    assert tags(probe(opus)["format"])["jammyband_lossless"] == "0"


def test_a_cover_does_not_masquerade_as_a_chart(tone_factory, tab_file, cover_file, tmp_path):
    """ffmpeg files an attached image as a video stream, not an attachment, so
    Jammy Band's 'every attachment is a tab' rule still holds with a cover in the
    package. Worth a test because it is ffmpeg's behaviour, not ours, and a
    version that changed it would embed a JPEG where a chart should be."""
    src = tone_factory("cover.mp3")
    out = to_mka(tmp_path / "cover.mka", src, tabs=[tab_file], cover=cover_file)

    assert len(attachments(out)) == 1
    assert tags(attachments(out)[0])["filename"] == tab_file.name
    images = [s for s in probe(out)["streams"]
              if s.get("codec_type") == "video"]
    assert len(images) == 1
    assert tags(images[0])["mimetype"] == "image/png"


def test_an_mp3s_own_artwork_is_not_carried_into_the_audio_track(
        tone_factory, tab_file, cover_file, tmp_path):
    """Plenty of MP3s hold their cover as a second stream. Mapping it too puts
    a still image in an audio-only container."""
    src = tone_factory("arted.mp3")
    with_art = tmp_path / "with_art.mp3"
    subprocess.run([
        ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(src), "-i", str(cover_file),
        "-map", "0:a", "-map", "1:v", "-c", "copy",
        "-id3v2_version", "3", str(with_art),
    ], check=True)

    out = to_mka(tmp_path / "arted.mka", with_art, tabs=[tab_file])
    assert len(audio_streams(out)) == 1
    assert [s for s in probe(out)["streams"] if s.get("codec_type") == "video"] == []


def test_nothing_is_published_that_cannot_be_read_back(tone_factory, tab_file, tmp_path):
    """And a failed write leaves no temp file behind for the next run to trip
    over -- a half-written .mka in a music folder is indistinguishable from a
    real one until something opens it."""
    src = tone_factory("bad.mp3")
    dest = tmp_path / "bad.mka"
    with pytest.raises(PackageError):
        to_mka(dest, src, tabs=[tab_file], quality="nonsense")
    assert not dest.exists()
    assert list(tmp_path.glob(".*tmp")) == []


def test_two_writers_at_once_do_not_corrupt_the_output(tone_factory, tab_file, tmp_path):
    """The temp name must be unique, not derived from the target. Deriving it
    puts both writers on one path and yields a Matroska that reports a
    plausible duration and then fails inside it. Two of those reached a real
    save folder in Jammy Band before this was found."""
    src = tone_factory("race.mp3", seconds=4.0)
    dest = tmp_path / "race.mka"
    errors = []

    def write():
        try:
            to_mka(dest, src, tabs=[tab_file], meta=SongMeta(title="Race"))
        except Exception as exc:  # noqa: BLE001 - reported, not swallowed
            errors.append(exc)

    threads = [threading.Thread(target=write) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    assert len(audio_streams(dest)) == 1
    assert len(attachments(dest)) == 1
    # The survivor must be whole, not merely present.
    from mka_maker.ffmpeg import check_not_truncated
    check_not_truncated(dest)


def test_a_song_with_no_chart_still_packages(tone_factory, tmp_path):
    """Jammy Band has nothing to follow, but the audio is still worth having in
    the format, and refusing would strand anything not yet transcribed."""
    src = tone_factory("bare.mp3")
    out = to_mka(tmp_path / "bare.mka", src)
    assert attachments(out) == []
    assert "jammyband_selected_tab" not in tags(probe(out)["format"])


def test_missing_inputs_are_named(tone_factory, tmp_path):
    src = tone_factory("ok.mp3")
    with pytest.raises(PackageError, match="tab file"):
        to_mka(tmp_path / "x.mka", src, tabs=[tmp_path / "nope.gp5"])
    with pytest.raises(PackageError, match="audio file"):
        to_mka(tmp_path / "x.mka", tmp_path / "nope.mp3")
    with pytest.raises(PackageError, match="cover"):
        to_mka(tmp_path / "x.mka", src, cover=tmp_path / "nope.jpg")
