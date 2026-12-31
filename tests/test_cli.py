"""The command line, exercised end to end against real ffmpeg."""

from __future__ import annotations

from pathlib import Path

from mka_maker.cli import main
from mka_maker.ffmpeg import probe


def library(root: Path, tone: bytes, songs=("Artist - One", "Artist - Two")) -> Path:
    for name in songs:
        folder = root / name
        folder.mkdir(parents=True)
        (folder / f"{name}.mp3").write_bytes(tone)
        (folder / f"{name}.gp5").write_bytes(b"chart" * 100)
    return root


def test_a_folder_of_songs_converts_in_one_run(tone_factory, tmp_path, capsys):
    src = library(tmp_path / "music", tone_factory("cli.mp3").read_bytes())
    out = tmp_path / "out"

    assert main([str(src), "-o", str(out)]) == 0
    written = sorted(p.name for p in out.glob("*.mka"))
    assert written == ["Artist - One.mka", "Artist - Two.mka"]
    assert "2 written, 0 skipped, 0 failed" in capsys.readouterr().out


def test_a_dry_run_writes_nothing(tone_factory, tmp_path, capsys):
    src = library(tmp_path / "music", tone_factory("dry.mp3").read_bytes())
    out = tmp_path / "out"

    assert main([str(src), "-o", str(out), "--dry-run"]) == 0
    assert list(out.glob("*.mka")) == []
    assert "would write" in capsys.readouterr().out


def test_existing_files_are_kept_unless_forced(tone_factory, tmp_path, capsys):
    src = library(tmp_path / "music", tone_factory("force.mp3").read_bytes(),
                  songs=("Artist - One",))
    out = tmp_path / "out"
    main([str(src), "-o", str(out)])
    first = (out / "Artist - One.mka").stat().st_mtime_ns

    main([str(src), "-o", str(out)])
    assert (out / "Artist - One.mka").stat().st_mtime_ns == first
    assert "skip" in capsys.readouterr().out

    main([str(src), "-o", str(out), "-f"])
    assert (out / "Artist - One.mka").stat().st_mtime_ns != first


def test_one_unreadable_file_does_not_end_the_batch(tone_factory, tmp_path, capsys):
    """The point of a batch tool is that it gets through the other 99."""
    src = library(tmp_path / "music", tone_factory("batch.mp3").read_bytes())
    broken = src / "Artist - Broken"
    broken.mkdir()
    (broken / "Artist - Broken.mp3").write_bytes(b"this is not an mp3")
    out = tmp_path / "out"

    assert main([str(src), "-o", str(out)]) == 1  # non-zero: something failed
    assert sorted(p.stem for p in out.glob("*.mka")) == ["Artist - One", "Artist - Two"]
    assert "2 written, 0 skipped, 1 failed" in capsys.readouterr().out


def test_output_lands_beside_the_source_when_no_folder_is_given(tone_factory, tmp_path):
    src = library(tmp_path / "music", tone_factory("beside.mp3").read_bytes(),
                  songs=("Artist - One",))
    assert main([str(src)]) == 0
    assert (src / "Artist - One" / "Artist - One.mka").is_file()


def test_the_quality_flag_reaches_the_encoder(tone_factory, tmp_path):
    src = library(tmp_path / "music", tone_factory("q.mp3").read_bytes(),
                  songs=("Artist - One",))
    out = tmp_path / "out"
    assert main([str(src), "-o", str(out), "-q", "lossless"]) == 0
    streams = probe(out / "Artist - One.mka")["streams"]
    assert [s["codec_name"] for s in streams if s["codec_type"] == "audio"] == ["flac"]


def test_a_missing_input_is_reported_rather_than_ignored(tmp_path, capsys):
    assert main([str(tmp_path / "nowhere")]) == 2
    assert "not found" in capsys.readouterr().err
