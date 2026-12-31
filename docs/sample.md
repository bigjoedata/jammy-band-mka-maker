# A song we can actually ship

`samples/Twelve Bar Blues in E/` holds a Guitar Pro chart and a recording of
it, both dedicated to the public domain under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). This is the
finding behind why they are generated rather than downloaded.

## What was looked for

A sample needs **both halves, freely licensed**: a recording, and a Guitar Pro
chart *of that same recording*. Either alone is useless — a chart with no audio
has nothing to follow, and audio with no chart is the case the tool already
handles.

## Recordings are easy

There is no shortage of freely licensed audio:

| source | licence | notes |
| --- | --- | --- |
| [Musopen](https://musopen.org/) | CC0 / CC BY-SA | 1,800+ recordings, FLAC and 256 kbps MP3 — but classical, so very little electric bass |
| [Free Music Archive](https://freemusicarchive.org/) | mixed, filterable | has genuinely CC0 artists; [HoliznaCC0](https://freemusicarchive.org/music/holiznacc0/) releases everything public domain, mostly lo-fi and phonk |
| [Chosic](https://www.chosic.com/free-music/all/?sort=&attribution=no) | CC0 | aggregates the attribution-free subset |

Any of these could supply the audio.

## Charts are the problem, and it is not a search problem

**There is no public-domain Guitar Pro repository.** The freely licensed
notation world — [Mutopia](https://www.mutopiaproject.org/), the
[Choral Public Domain Library](https://www.cpdl.org/), Musopen's sheet music —
is LilyPond, MusicXML, MIDI and PDF, of classical repertoire. Guitar Pro
archives exist in quantity and every one of them is a collection of somebody's
unlicensed transcriptions of copyrighted songs.

That asymmetry is structural rather than accidental. A transcription is a
derivative work of the song, so a chart of a copyrighted song cannot be freely
licensed by the transcriber no matter how willing they are; and the songs old
enough to be public domain are largely from before anyone wrote tab for
electric bass.

**Two copyrights, and both must clear.** The composition and the recording are
separate. A CC0 recording of a copyrighted song does not make a chart of it
distributable, which rules out the otherwise-obvious route of pairing a Free
Music Archive track with a transcription of it — unless the transcription is
also ours to give away.

## So both halves are made here

`tools/make_sample.py` writes the chart with
[PyGuitarPro](https://pyguitarpro.readthedocs.io/) and renders the audio with
Karplus-Strong, and both are dedicated CC0. The form is a twelve-bar blues in
E, which is an idiom rather than anyone's work; the bassline over it and the
rendering of it are original and given away.

Being generated is not a compromise here — it is the only way the two halves
are guaranteed to be a chart *of* that recording. They come from one table in
the script, so the alignment is exact by construction rather than by
transcription, which makes the sample a usable end-to-end test as well as a
demonstration (`tests/test_sample.py` checks the recording note for note
against the chart, by FFT).

## Two things learned making it

**`Beat.status` defaults to `empty`, and an empty beat writes no notes.** The
file then reads back as one beat per bar carrying every note of that bar — a
four-note chord where a walking figure should be. It looks entirely correct in
a chart viewer, because the durations are right; only playing it, or reading
the beat start times back, shows it.

**Karplus-Strong is not enough for a bass on its own.** White-noise excitation
spreads energy evenly across the harmonics, and at 41 Hz that leaves the
fundamental quieter than the fifth partial: measured, the strongest partial was
the fundamental on 8 of 48 notes. Filtering the excitation hard got it to 26;
adding the fundamental explicitly, as a decaying sine under the pluck, got all
48. This matters beyond how it sounds — every stage downstream inherits it, and
a "bass" whose fundamental is weaker than its harmonics is exactly what makes a
pitch tracker report octave errors.

## Regenerating it

```bash
pip install pyguitarpro numpy soundfile      # dev only
python3 tools/make_sample.py
```
