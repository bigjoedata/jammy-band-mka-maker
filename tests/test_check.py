from pathlib import Path

from mka_maker.check import check
from mka_maker.mka import SongMeta, to_mka


def test_a_good_file_passes_and_a_cut_one_does_not(tmp_path, tone_factory, tab_file):
    out = to_mka(tmp_path / "s.mka", tone_factory("long.wav", seconds=20), tabs=[tab_file], meta=SongMeta(title="Song", artist="Artist"))
    facts, wrong = check(out)
    assert not wrong
    assert "Artist - Song" in facts[0] and tab_file.name in facts[2]
    cut = Path(tmp_path / "cut.mka")
    cut.write_bytes(out.read_bytes()[: out.stat().st_size // 2])
    assert check(cut)[1]


def test_a_file_with_no_chart_is_reported(tmp_path, tone_factory):
    out = to_mka(tmp_path / "s.mka", tone_factory("a.wav"), tabs=[], meta=SongMeta(title="Song"))
    assert check(out)[1] == ["no chart attached"]
