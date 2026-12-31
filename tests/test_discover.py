"""Finding what goes with what. The rules are loose on purpose -- a batch tool
that refuses anything whose naming is imperfect is useless on a real library."""

from __future__ import annotations

from pathlib import Path

from mka_maker.discover import (
    _split_artist_title, find_cover, find_jobs, job_for, output_name,
)


def song_folder(root: Path, name: str, *, audio="song.mp3", tabs=(), images=()):
    folder = root / name
    folder.mkdir(parents=True, exist_ok=True)
    for filename in (*tabs, *images):
        (folder / filename).write_bytes(b"x" * 64)
    return folder


def test_artist_and_title_come_from_the_first_separator_only():
    assert _split_artist_title("Steely Dan - Peg") == ("Steely Dan", "Peg")
    # Splitting on the last one makes the artist absorb most of the title.
    assert _split_artist_title("Pulp - This Is Hardcore - Live") == (
        "Pulp", "This Is Hardcore - Live")
    assert _split_artist_title("Peg") == ("", "Peg")


def test_a_leading_track_number_is_not_an_artist():
    assert _split_artist_title("04 - Peg") == ("", "Peg")
    assert _split_artist_title("04. Steely Dan - Peg") == ("Steely Dan", "Peg")


def test_the_folder_supplies_the_artist_and_the_file_the_title(tone_factory, tmp_path):
    """Both layouts in the wild put the artist on the folder -- one folder per
    song ("Steely Dan - Peg/") and one per album ("Steely Dan - Aja/") -- so
    reading the artist there is right either way. The title is not: an album
    folder is named for the album, so the filename keeps that job whenever it
    has anything to say."""
    tone = tone_factory("plain.mp3").read_bytes()

    per_song = tmp_path / "Steely Dan - Peg"
    per_song.mkdir()
    (per_song / "Peg.mp3").write_bytes(tone)
    job = job_for(per_song / "Peg.mp3")
    assert (job.meta.artist, job.meta.title) == ("Steely Dan", "Peg")

    per_album = tmp_path / "Steely Dan - Aja"
    per_album.mkdir()
    (per_album / "04 - Peg.mp3").write_bytes(tone)
    job = job_for(per_album / "04 - Peg.mp3")
    assert (job.meta.artist, job.meta.title) == ("Steely Dan", "Peg")


def test_the_files_own_tags_beat_its_name(tone_factory, tmp_path):
    """A filename has been renamed by whatever ripped or downloaded it."""
    import subprocess
    from mka_maker.ffmpeg import ffmpeg_path
    src = tone_factory("tagged_src.mp3")
    audio = tmp_path / "Wrong Artist - Wrong Title.mp3"
    subprocess.run([
        ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error", "-i", str(src),
        "-c", "copy", "-metadata", "title=Josie", "-metadata", "artist=Steely Dan",
        str(audio)], check=True)

    job = job_for(audio)
    assert (job.meta.artist, job.meta.title) == ("Steely Dan", "Josie")


def test_one_song_in_a_folder_takes_every_chart_in_it(tone_factory, tmp_path):
    """An archive often holds several transcriptions of one song, and Jammy Band
    embeds all of them rather than picking for the player."""
    folder = song_folder(tmp_path, "Artist - Song",
                         tabs=("take1.gp5", "take2.gp4", "notes.txt"))
    audio = folder / "Artist - Song.mp3"
    audio.write_bytes(tone_factory("one.mp3").read_bytes())

    job = job_for(audio)
    assert [p.name for p in job.tabs] == ["take1.gp5", "take2.gp4"]


def test_two_songs_in_one_folder_do_not_swap_charts(tone_factory, tmp_path):
    folder = song_folder(tmp_path, "Mixed", tabs=("A - One.gp5", "B - Two.gp5"))
    tone = tone_factory("two.mp3").read_bytes()
    (folder / "A - One.mp3").write_bytes(tone)
    (folder / "B - Two.mp3").write_bytes(tone)

    jobs = {job.audio.stem: job for job in find_jobs(folder)}
    assert [p.name for p in jobs["A - One"].tabs] == ["A - One.gp5"]
    assert [p.name for p in jobs["B - Two"].tabs] == ["B - Two.gp5"]


def test_a_conventional_name_wins_and_ambiguity_is_left_alone(tmp_path):
    named = song_folder(tmp_path, "named", images=("scan3.png", "cover.jpg"))
    assert find_cover(named).name == "cover.jpg"

    single = song_folder(tmp_path, "single", images=("whatever.png",))
    assert find_cover(single).name == "whatever.png"

    # Several unconventionally-named images are scans of something, not a
    # cover, and guessing would put the wrong picture on the song.
    many = song_folder(tmp_path, "many", images=("p1.png", "p2.png", "p3.png"))
    assert find_cover(many) is None

    assert find_cover(song_folder(tmp_path, "none")) is None


def test_output_names_survive_a_slash_in_the_artist(tone_factory, tmp_path):
    folder = tmp_path / "AC_DC - Back In Black"
    folder.mkdir()
    audio = folder / "AC/DC - Back In Black.mp3".replace("/", "_")
    audio.write_bytes(tone_factory("acdc.mp3").read_bytes())
    job = job_for(audio)
    job.meta.artist = "AC/DC"
    job.meta.title = "Back In Black"
    assert output_name(job) == "AC_DC - Back In Black.mka"


def test_a_single_file_is_a_job_and_a_non_audio_file_is_not(tone_factory, tmp_path):
    audio = tmp_path / "Artist - Song.mp3"
    audio.write_bytes(tone_factory("single.mp3").read_bytes())
    assert len(find_jobs(audio)) == 1

    other = tmp_path / "readme.txt"
    other.write_text("not audio")
    assert find_jobs(other) == []
    assert find_jobs(tmp_path / "nowhere") == []
