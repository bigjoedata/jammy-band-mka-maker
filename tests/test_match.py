from pathlib import Path

import pytest

from mka_maker.match import Charts, chart_names, name_of, score

ROOT = Path("/charts")


def charts(*names):
    return Charts(ROOT, [ROOT / n for n in names])


def best(song, *names, **kw):
    found = charts(*names).find(song, **kw)
    return [(s, p.name) for s, p in found]


@pytest.mark.parametrize("artist,title,chart", [
    ("Bob Marley & The Wailers", "Waiting in Vain", "Marley, Bob - Waiting In Vain.gp3"),
    ("AC/DC", "Back in Black", "Acdc - Back In Black (5).gp4"),
    ("R.E.M.", "Losing My Religion", "rem - losing my religion.gp5"),
    ("Beyoncé", "Déjà Vu", "Beyonce - Deja Vu.gp5"),
    ("The White Stripes", "Seven Nation Army - 2003 Remaster", "White Stripes - Seven Nation Army (2).gp4"),
    ("Guns N' Roses", "Sweet Child O' Mine", "Guns N' Roses - Sweet Child O ' Mine (4).gp4"),
    ("Pulp", "Common People", "Common People - Pulp.gp4"),
    ("Pulp", "Common People", "Pulp/Common People.gp4"),
    ("Pulp", "Common People", "pulp_-_common_people.gp4"),
])
def test_the_same_song_written_differently(artist, title, chart):
    assert best(name_of(title, [artist]), chart)[0][0] >= 95


@pytest.mark.parametrize("artist,title,chart", [
    ("Steely Dan", "Black Friday", "Megadeth - Black Friday.gp4"),
    ("Kreutzer", "Study No. 3", "Kreutzer - Study No. 4.gp3"),
    ("Radiohead", "Creep", "Creed - Creep.gp4"),
    ("Black", "Wonderful Life", "Black Sabbath - Wonderful Lies.gp4"),
])
def test_other_songs_are_not_offered(artist, title, chart):
    assert all(s < 80 for s, _ in best(name_of(title, [artist]), chart))


def test_without_an_artist_a_match_stays_under_the_default():
    assert best(name_of("Creep"), "Radiohead - Creep.gp4") == [(75, "Radiohead - Creep.gp4")]
    assert best(name_of("Creep"), "Creed - Bullets.gp4") == []


def test_a_folder_can_confirm_an_artist_but_not_rule_one_out():
    song = name_of("Common People", ["Pulp"])
    assert best(song, "Pulp/Common People.gp4")[0][0] == 100
    assert best(song, "GP4/Common People.gp4")[0][0] == 75


def test_a_live_take_prefers_a_live_chart():
    song = name_of("Under the Bridge (Live)", ["Red Hot Chili Peppers"])
    found = best(song, "Red Hot Chili Peppers - Under The Bridge.gp4", "Red Hot Chili Peppers - Under The Bridge (Live).gp3")
    assert [n[-9:] for _, n in found] == ["Live).gp3", "ridge.gp4"] and found[1][0] >= 80


def test_any_artist_lets_a_title_do():
    song = name_of("Black Friday", ["Steely Dan"])
    assert best(song, "Megadeth - Black Friday.gp4", any_artist=True)[0][0] >= 80


def test_scores_stay_in_range():
    for chart in chart_names(ROOT / "A - B.gp4", ROOT):
        assert 0 <= score(name_of("B", ["A"]), chart) <= 100
