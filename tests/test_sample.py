"""The bundled sample must actually be what it claims: a chart and a recording
of the same thing. It ships as a demonstration and as the one end-to-end case
anyone can run after cloning, so a drift between the two halves would be worse
than having no sample at all."""

from __future__ import annotations

from pathlib import Path

import pytest

from mka_maker.discover import job_for
from mka_maker.ffmpeg import probe, tags
from mka_maker.mka import to_mka

SAMPLE = Path(__file__).resolve().parent.parent / "samples" / "Twelve Bar Blues in E"
AUDIO = SAMPLE / "Twelve Bar Blues in E.flac"
CHART = SAMPLE / "Twelve Bar Blues in E.gp5"

pytestmark = pytest.mark.skipif(
    not AUDIO.is_file(), reason="sample not generated; run tools/make_sample.py")


def test_the_sample_is_found_as_one_song_with_its_chart():
    job = job_for(AUDIO)
    assert job.meta.title == "Twelve Bar Blues in E"
    assert job.meta.artist == "mka_maker"
    assert [p.name for p in job.tabs] == [CHART.name]


def test_the_sample_packages_and_keeps_its_chart(tmp_path):
    out = to_mka(tmp_path / "sample.mka", AUDIO, tabs=[CHART],
                 meta=job_for(AUDIO).meta)
    streams = probe(out)["streams"]
    audio = [s for s in streams if s["codec_type"] == "audio"]
    assert len(audio) == 1 and tags(audio[0])["title"] == "mix"
    assert len([s for s in streams if s["codec_type"] == "attachment"]) == 1
    assert tags(probe(out)["format"])["title"] == "Twelve Bar Blues in E"


def test_the_recording_plays_what_the_chart_says():
    """Note for note, by FFT. Both halves come from one table in
    tools/make_sample.py, so this is really a check that the generator's two
    outputs have not drifted apart -- which they did once, when every beat in
    a bar was written at the bar's own start and the recording walked while
    the chart played chords."""
    numpy = pytest.importorskip("numpy")
    sf = pytest.importorskip("soundfile")
    guitarpro = pytest.importorskip("guitarpro")

    data, sr = sf.read(AUDIO)
    mono = data.mean(axis=1)

    song = guitarpro.parse(str(CHART))
    tempo = song.tempo
    quarter = guitarpro.Duration.quarterTime
    events = []
    for measure in song.tracks[0].measures:
        for beat in measure.voices[0].beats:
            for note in beat.notes:
                # string 1 is the highest; open pitches are stored per string.
                open_pitch = next(s.value for s in song.tracks[0].strings
                                  if s.number == note.string)
                seconds = (beat.start - quarter) / quarter * (60.0 / tempo)
                events.append((seconds, open_pitch + note.value))

    assert len(events) == 48
    # A walking line, not a chord on beat one.
    assert len({round(t, 3) for t, _ in events}) == 48

    for start, midi in events:
        segment = mono[int((start + 0.05) * sr):int((start + 0.35) * sr)]
        windowed = segment * numpy.hanning(len(segment))
        spectrum = numpy.abs(numpy.fft.rfft(windowed, 1 << 16))
        freqs = numpy.fft.rfftfreq(1 << 16, 1 / sr)
        band = (freqs > 30) & (freqs < 500)
        peak = freqs[band][numpy.argmax(spectrum[band])]
        expected = 440.0 * 2 ** ((midi - 69) / 12)
        # The strongest partial must be the fundamental. Karplus-Strong alone
        # fails this on a bass -- see the generator.
        assert abs(peak / expected - 1) < 0.03, (
            f"note at {start:.2f}s should be MIDI {midi} ({expected:.1f} Hz), "
            f"strongest partial was {peak:.1f} Hz")
