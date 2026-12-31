#!/usr/bin/env python3
"""Generate the bundled sample song: a chart and the audio that matches it.

**Why this exists rather than a download.** A sample needs a recording *and*
a Guitar Pro chart of that same recording, both freely licensed. Freely
licensed recordings are easy (CC0 catalogues are large); freely licensed
Guitar Pro charts essentially do not exist -- there is no public-domain tab
repository, and every archive of them is a collection of somebody's
unlicensed work. docs/sample.md has the full finding.

So both halves are made here instead, and both are dedicated to the public
domain under CC0. The chord form is a twelve-bar blues in E, which is an
idiom rather than a work; the bassline over it, and this rendering of it, are
ours and given away.

The audio is synthesised by Karplus-Strong plucked string -- an algorithm from
1983, in about fifteen lines -- so nothing needs a soundfont or a synth
installed.

    pip install pyguitarpro numpy      # dev-only; mka_maker needs neither
    python3 tools/make_sample.py
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

TITLE = "Twelve Bar Blues in E"
ARTIST = "mka_maker"
TEMPO = 96
SR = 44100

OPEN_MIDI = (28, 33, 38, 43)      # E1 A1 D2 G2, low string first
STRING_COUNT = 4

# A walking twelve-bar blues, four quarter notes to the bar, written as
# (string, fret) with string 0 = low E. The shape is root-third-fifth-sixth
# over each chord, which is what makes it worth practising and also what makes
# it legible on the highway: every bar moves.
E, A, B = 0, 1, 2
_FIGURES = {
    # root on the low E (fret 0), A (0) and A (2) respectively
    "E": [(0, 0), (0, 4), (1, 2), (1, 4)],
    "A": [(1, 0), (1, 4), (2, 2), (2, 4)],
    "B": [(1, 2), (1, 6), (2, 4), (2, 6)],
}
FORM = ["E", "E", "E", "E", "A", "A", "E", "E", "B", "A", "E", "B"]


def build_song():
    import guitarpro as gp

    song = gp.Song()
    song.title = TITLE
    song.artist = ARTIST
    song.album = "Jammy Band samples"
    song.copyright = "CC0 1.0 Universal (public domain dedication)"
    song.tempo = TEMPO
    song.notice = ["Public domain. Made by tools/make_sample.py in mka_maker."]

    track = song.tracks[0]
    track.name = "Bass"
    track.channel.instrument = 33          # GM Electric Bass (finger)
    track.strings = [gp.GuitarString(number=i + 1, value=v)
                     for i, v in enumerate(reversed(OPEN_MIDI))]
    track.fretCount = 24

    # One MeasureHeader per bar; the track's measures point at them. Guitar Pro
    # shares headers across every track, which is exactly why Jammy Band can align
    # once and switch parts without re-aligning.
    # Tick positions have to be set by hand when building a file rather than
    # reading one. Without them every beat in a bar sits at the bar's own
    # start, which reads back as a four-note chord on beat one -- and looks
    # entirely correct in a chart viewer, because the durations are right.
    quarter = gp.Duration.quarterTime          # 960
    bar_ticks = 4 * quarter
    song.measureHeaders = []
    track.measures = []
    for number, chord in enumerate(FORM, start=1):
        header = gp.MeasureHeader(number=number)
        header.timeSignature.numerator = 4
        header.timeSignature.denominator.value = 4
        # Guitar Pro counts ticks from 1 quarter, not from 0.
        header.start = quarter + (number - 1) * bar_ticks
        song.measureHeaders.append(header)

        measure = gp.Measure(track, header)
        voice = measure.voices[0]
        voice.beats = []
        for position, (string, fret) in enumerate(_FIGURES[chord]):
            beat = gp.Beat(voice)
            beat.start = header.start + position * quarter
            beat.duration = gp.Duration(value=4)      # quarter note
            # Beat.status defaults to `empty`, and an empty beat writes no
            # notes at all -- the file then reads back as one beat per bar
            # carrying every note of it, which is a four-note chord where a
            # walking figure should be.
            beat.status = gp.BeatStatus.normal
            note = gp.Note(beat)
            note.value = fret
            # Guitar Pro numbers strings from 1 = highest pitch, the opposite
            # of the low-first order used above.
            note.string = STRING_COUNT - string
            note.type = gp.NoteType.normal
            beat.notes = [note]
            voice.beats.append(beat)

        track.measures.append(measure)
    return song


def note_times():
    """(start, end, midi) for every note, from the same data the chart uses."""
    spb = 60.0 / TEMPO
    out = []
    t = 0.0
    for chord in FORM:
        for string, fret in _FIGURES[chord]:
            out.append((t, t + spb * 0.92, OPEN_MIDI[string] + fret))
            t += spb
    return out


def render(notes) -> "np.ndarray":
    """Karplus-Strong: a burst of noise round a delay line the length of one
    period, low-pass filtered each time round. Crude, and unmistakably a
    plucked string."""
    import numpy as np

    rng = np.random.default_rng(0)
    total = int((notes[-1][0] + 1.5) * SR)
    buf = np.zeros(total, dtype=np.float32)

    for start, end, midi in notes:
        freq = 440.0 * 2 ** ((midi - 69) / 12)
        period = max(2, int(SR / freq))
        # The excitation is low-passed noise, not white. White noise spreads
        # energy evenly over the harmonics, and at 41 Hz that leaves the
        # fundamental quieter than the fifth partial -- measurably (the FFT
        # peak lands on 5*f0) and audibly, since the note then reads as a
        # thin mid-range pluck rather than a bass.
        burst = rng.uniform(-1, 1, period).astype(np.float32)
        ring = np.empty_like(burst)
        acc = 0.0
        for n in range(period):
            acc += 0.015 * (burst[n] - acc)     # one-pole low pass
            ring[n] = acc
        ring -= ring.mean()                      # no DC, or the note thumps
        length = int((end - start) * SR)
        voice = np.empty(length, dtype=np.float32)
        i = 0
        for n in range(length):
            voice[n] = ring[i]
            # The averaging is the damping: high partials die first, as on a
            # real string, which is what stops it sounding like a buzzer.
            ring[i] = 0.498 * (ring[i] + ring[(i + 1) % period])
            i = (i + 1) % period
        # Karplus-Strong alone leaves the fundamental quieter than the fifth
        # partial down at 41 Hz -- measured, the strongest partial was the
        # fundamental on 26 of 48 notes even with the excitation filtered
        # hard. So the fundamental is added explicitly, a decaying sine under
        # the pluck. With it, all 48. A bass whose fundamental is weaker than
        # its harmonics reads as a thin mid-range pluck, and every stage
        # downstream -- separation, pitch tracking -- inherits that.
        t = np.arange(length, dtype=np.float32) / SR
        body = np.sin(2 * np.pi * freq * t) * np.exp(-t * 2.2)
        voice = voice * 0.55 + body.astype(np.float32) * 0.45

        # A short fade out, or every note ends on a click.
        fade = min(length, int(0.02 * SR))
        voice[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
        at = int(start * SR)
        buf[at:at + length] += voice * 0.6

    peak = float(np.max(np.abs(buf))) or 1.0
    return (buf / peak * 0.7).astype(np.float32)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("-o", "--out", type=Path, default=Path("samples") / TITLE)
    args = parser.parse_args(argv)

    try:
        import guitarpro  # noqa: F401
        import numpy as np
        import soundfile as sf
    except ImportError as exc:
        print(f"this script needs its dev extras: pip install pyguitarpro numpy "
              f"soundfile  ({exc})", file=sys.stderr)
        return 1

    args.out.mkdir(parents=True, exist_ok=True)
    gp_path = args.out / f"{TITLE}.gp5"
    wav_path = args.out / f"{TITLE}.wav"
    flac_path = args.out / f"{TITLE}.flac"

    import guitarpro
    guitarpro.write(build_song(), str(gp_path))
    print(f"  {gp_path}  ({gp_path.stat().st_size:,} bytes)")

    audio = render(note_times())
    sf.write(wav_path, np.stack([audio, audio], axis=1), SR)
    # Tag it on the way to FLAC. The packager reads a file's own tags before
    # it falls back to the filename, so a tagged sample exercises the path
    # that matters and arrives in Jammy Band named properly.
    subprocess.run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(wav_path),
        "-metadata", f"title={TITLE}",
        "-metadata", f"artist={ARTIST}",
        "-metadata", "copyright=CC0 1.0 Universal (public domain dedication)",
        str(flac_path)], check=True)
    wav_path.unlink()
    print(f"  {flac_path}  ({flac_path.stat().st_size:,} bytes)")

    (args.out / "LICENSE.txt").write_text(
        "Twelve Bar Blues in E\n"
        "Chart and recording both dedicated to the public domain under\n"
        "CC0 1.0 Universal: https://creativecommons.org/publicdomain/zero/1.0/\n"
        "Generated by tools/make_sample.py in mka_maker.\n"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
