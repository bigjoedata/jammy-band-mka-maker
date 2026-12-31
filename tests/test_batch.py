"""Whole folders, with Demucs stood in for but the rest real: ffmpeg, Node, and
the page's own code. What matters most is that nothing is ever overwritten."""

import json
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
from mka_maker import batch, cli, separate, server  # noqa: E402
from mka_maker.check import check  # noqa: E402

SAMPLE = Path(__file__).resolve().parent.parent / "samples" / "Twelve Bar Blues in E"


@pytest.fixture
def folders(tmp_path, monkeypatch):
    try:
        batch.find_node()
    except batch.BatchError:
        pytest.skip("no Node")
    monkeypatch.setattr(separate, "available", lambda: True)
    monkeypatch.setattr(separate, "separate", lambda audio, progress: {s: audio / 4 for s in separate.STEMS})
    charts, music = tmp_path / "charts", tmp_path / "music" / "Trad"
    charts.mkdir(), music.mkdir(parents=True)
    chart = next(p for p in SAMPLE.iterdir() if p.suffix in batch.match.FORMATS)
    shutil.copy(chart, charts / f"Trad - Twelve Bar Blues in E{chart.suffix}")
    subprocess.run(["ffmpeg", "-v", "error", "-i", next(SAMPLE.glob("*.flac")), "-map_metadata", "-1", music / "01 Twelve Bar Blues in E.mp3"], check=True)
    return ["batch", "--charts", str(charts), "--music", str(tmp_path / "music"), "--out", str(tmp_path / "out")], tmp_path


def songs(root):
    return {p.name: p.read_bytes() for p in (root / "out").glob("*.mka")}


def test_makes_a_song_then_leaves_it_alone(folders, capsys, monkeypatch):
    args, root = folders
    assert cli.main(args) == 0
    made = songs(root)
    assert list(made) == ["Trad - Twelve Bar Blues in E.mka"]
    facts, wrong = check(root / "out" / next(iter(made)))
    assert not wrong and any("bars" in f for f in facts)
    # Again: skipped before any work is done.
    monkeypatch.setattr(separate, "separate", lambda *a: pytest.fail("split a song that was there already"))
    assert cli.main(args) == 0
    assert "1 skipped" in capsys.readouterr().out
    assert songs(root) == made
    assert len(list((root / "out").glob("*.csv"))) == 2
    assert not [p for p in (root / "out").iterdir() if p.name.startswith(".")]


def test_a_file_of_any_kind_with_the_name_is_safe(folders):
    args, root = folders
    (root / "out").mkdir()
    (root / "out" / "Trad - Twelve Bar Blues in E.mka").write_bytes(b"mine")
    assert cli.main(args) == 0
    assert list(songs(root).values()) == [b"mine"]
    assert cli.main([*args, "--overwrite"]) == 0
    assert len(next(iter(songs(root).values()))) > 1000


def test_a_file_that_appears_meanwhile_is_safe(folders, monkeypatch):
    args, root = folders
    dest = root / "out" / "Trad - Twelve Bar Blues in E.mka"

    def slow(audio, progress):
        dest.write_bytes(b"someone else's")
        return {s: audio / 4 for s in separate.STEMS}

    monkeypatch.setattr(separate, "separate", slow)
    assert cli.main(args) == 0
    assert dest.read_bytes() == b"someone else's"


@pytest.mark.parametrize("links", [True, False])
def test_place_refuses_a_taken_name(tmp_path, monkeypatch, links):
    if not links:  # an exFAT card, say
        monkeypatch.setattr(os, "link", lambda *a: (_ for _ in ()).throw(PermissionError(1, "no links here")))
    new, dest = tmp_path / "new", tmp_path / "song.mka"
    new.write_bytes(b"new")
    dest.write_bytes(b"old")
    with pytest.raises(FileExistsError):
        batch.place(new, dest)
    assert dest.read_bytes() == b"old"
    dest.unlink()
    batch.place(new, dest)
    assert dest.read_bytes() == b"new"


def test_a_dry_run_writes_nothing(folders, capsys):
    args, root = folders
    assert cli.main([*args, "--dry-run"]) == 0
    assert "1 matched" in capsys.readouterr().out
    assert not (root / "out").exists()


def test_two_recordings_of_one_song_make_one_file(folders, capsys):
    args, root = folders
    shutil.copy(next((root / "music" / "Trad").iterdir()), root / "music" / "Trad" / "Twelve Bar Blues in E.mp3")
    cli.main(args)
    assert "same name as" in capsys.readouterr().out
    assert len(songs(root)) == 1


def test_a_chart_beside_its_recording_needs_no_artist(tmp_path, folders, capsys):
    assert cli.main(["batch", "--charts", str(SAMPLE), "--music", str(SAMPLE), "--out", str(tmp_path / "x"), "-n"]) == 0
    assert "1 matched" in capsys.readouterr().out


def test_a_bad_file_does_not_stop_the_rest(folders, capsys):
    args, root = folders
    (root / "music" / "Trad" / "00 Twelve Bar Blues in E.mp3").write_bytes(b"nonsense")
    (root / "music" / "Trad" / "02 Nothing Like It.wav").write_bytes(next((root / "music" / "Trad").glob("01*")).read_bytes())
    assert cli.main(args) == 1
    out = capsys.readouterr().out
    assert "1 made, 1 without a matching chart, 1 failed" in out
    assert len(songs(root)) == 1


def test_a_chart_of_the_wrong_length_is_not_tried(folders, tone_factory, capsys, monkeypatch):
    args, root = folders
    song = next((root / "music" / "Trad").iterdir())
    song.unlink()
    shutil.copy(tone_factory("short.wav", seconds=6), song.with_suffix(".wav"))
    monkeypatch.setattr(separate, "separate", lambda *a: pytest.fail("split it anyway"))
    assert cli.main(args) == 0
    assert "no chart of the right length" in capsys.readouterr().out


def test_track_numbers_are_not_names(tmp_path):
    def title(name, *others):
        for n in (name, *others):
            (tmp_path / n).touch()
        return batch._unnumbered(tmp_path / name)
    assert title("99 Problems.mp3") == "99 Problems"
    assert title("2-11 Peg.mp3") == "Peg"
    assert title("11 Aja.mp3", "01 Black Cow.mp3") == "Aja"


def test_names_are_safe_on_any_disk():
    assert batch.file_name("AC/DC", 'What? "Yes": <1>') == "AC_DC - What_ _Yes__ _1_.mka"
    assert batch.file_name("", "CON") == "CON_.mka"
    assert len(batch.file_name("", "é" * 300).encode()) < 255


def test_it_asks_for_the_folders_it_needs(tmp_path, capsys):
    assert cli.main(["batch", "--charts", str(tmp_path), "--out", str(tmp_path)]) == 2
    assert cli.main(["batch", "--feedpaks", str(tmp_path / "none"), "--out", str(tmp_path), "-n"]) == 2


# --- from the page --------------------------------------------------------------

def test_the_page_can_do_a_folder_but_not_overwrite(folders):
    args, root = folders
    httpd = server.serve(port=0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_port}/api/batch"

    def post(body, **headers):
        req = urllib.request.Request(base, json.dumps(body).encode(), {"Content-Type": "application/json", **headers})
        return urllib.request.urlopen(req).status

    def refused(*a, **kw):
        with pytest.raises(urllib.error.HTTPError) as err:
            post(*a, **kw)
        return err.value.code

    ask = {"charts": args[2], "music": args[4], "out": args[6], "quality": "high", "overwrite": True}
    assert refused(ask, **{"Sec-Fetch-Site": "cross-site"}) == 403
    assert refused(ask, Host="evil.example.com") == 403
    assert refused(ask, **{"Content-Type": "text/plain"}) == 403
    assert refused({**ask, "out": "relative"}) == 400
    (root / "out").mkdir()
    (root / "out" / "Trad - Twelve Bar Blues in E.mka").write_bytes(b"mine")
    assert post(ask) == 200
    for _ in range(100):
        state = json.loads(urllib.request.urlopen(base).read())
        if not state["running"]:
            break
        time.sleep(0.1)
    assert [d["state"] for d in state["done"]] == ["skipped"]
    assert list(songs(root).values()) == [b"mine"]
    httpd.shutdown()


def test_a_page_others_can_reach_does_not_touch_folders(monkeypatch):
    monkeypatch.delenv("MKA_MAKER_BATCH", raising=False)
    httpd = server.serve("0.0.0.0", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_port}/api"
    assert json.loads(urllib.request.urlopen(f"{base}/info").read())["batch"] is False
    with pytest.raises(urllib.error.HTTPError):
        urllib.request.urlopen(urllib.request.Request(f"{base}/batch", b"{}", {"Content-Type": "application/json"}))
    httpd.shutdown()
