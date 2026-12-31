# The Jammy Band `.mka` package

One file per song, holding everything Jammy Band needs to practice it offline:
the audio, every chart it knows for that song, and enough metadata to put the
two back together. Opening one costs a file read. Rebuilding what is inside it
costs a download and a separation run.

It is an ordinary **Matroska** container. Any player will play the audio and
any Matroska tool will list the attachments; nothing here is a private
encoding. `ffprobe -show_streams -show_format` tells you everything below.

---

## Why a container at all

The alternative was a folder per song, or a zip. A container was chosen
because the audio is the bulk of the payload and Matroska stores multiple
audio tracks natively — so the four separated stems stay one file, stay in
sync by construction, and stay seekable without unpacking anything first.

**Four tracks, not a mixdown.** The mixer is the point of the app: bass muted,
drums up, everything else where you left it. A stereo bounce would throw that
away and make reopening a song mean separating it again, which is the
expensive step (~18 s for a 4-minute song, measured on an M4).

---

## Layout

### Audio tracks

Either of two shapes. Readers must handle both; `jammyband_stems` says which.

**Separated** (`jammyband_stems=separated`) — four tracks, in this order:

| index | track title | what it is |
| --- | --- | --- |
| 0 | `drums` | separated drums |
| 1 | `bass` | separated bass |
| 2 | `other` | guitars, keys, everything else |
| 3 | `vocals` | separated vocals |

The order matches `config.STEMS`, but a reader should match on the track's
`title` tag rather than its index — that is what makes the file survive a
future reordering.

**Mixdown** (`jammyband_stems=mix`) — one track titled `mix`, the song as it
came. This is what [Jammy Band MKA Maker](https://github.com/bigjoedata/jammy-band-mka-maker)
writes when it packs a folder without separating it.
Jammy Band on the Mac separates such a file on first open (and remembers the
result); saving it there writes the separated shape. The phone app writes this
shape when it could not separate the song; where it can, it writes the
separated one.

A `mix` track keeps the codec it arrived in, so a reader has to expect MP3,
AAC, Opus, Vorbis, FLAC or 16-bit PCM. An MP3's or AAC's encoder lead-in stays
in the track; `CodecDelay` states it where the writer knew it, and only that
much may be trimmed, or the timing below shifts by up to 48 ms.

Requiring the separated shape would have meant the packager ran demucs before
it could write anything at all — making "package this folder of music" as
expensive as the thing this format exists to avoid.

### Attachments

One or more charts, Guitar Pro (`application/x-guitar-pro`) or MIDI
(`audio/midi`), each attached with `-attach` and carrying
`mimetype` and `filename`. A song usually has several arrangements in the
archive and which one suits a player is a matter of taste, so all of them are
embedded rather than only the one that happened to be open. `filename` is the
original archive name, which is also how the library matches a save back to
its catalog entries.

An optional cover image may be attached the same way, with an image mimetype.

**Timing** (optional). `jammyband-sync.json`, mimetype `application/json`, says
where each bar of one chart falls in this recording, so a reader need not work
it out. It goes last, leaving the charts' indices alone, and readers that do
not know it must not take it for a chart.

```
{ "version": 1, "tab_index": 0, "part_index": 2,
  "techniques": true,            // notes say how they are played; optional
  "approximate": false,          // timing found, but not confidently
  "transpose": 0,                // semitones the record sits from the chart
  "bars":  [[start_s, end_s, printed_number, beats], ...],   // as played
  "parts": [{ "index", "label", "family", "tuning", "lanes",
              "notes": [[start_s, end_s, lane, fret, midi, how?], ...] }],
  "lyrics": [{ "start": s, "words": [[start_s, "syl"], [start_s, "la-ble "], ...] }] }
```

`how` is there only for a note that is more than plucked and held, and holds only
what applies. Skip any key you don't know.

| key | value |
| --- | --- |
| `slide`, `legato` | the fret it slides to; `legato` if the arrival isn't picked, and that note then has `slid` |
| `out`, `in` | 1 or -1: slides away up or down; is slid into from below or above |
| `bend`, `whammy` | `[[at, semitones], ...]`, `at` from 0 to 1 through the note |
| `vibrato`, `accent` | 1, or 2 for wide or heavy |
| `hammer`, `pull`, `tap`, `lefttap`, `slap`, `pop` | true |
| `palm`, `dead`, `ghost`, `staccato`, `ring`, `grace`, `fade`, `tremolo` | true |
| `harmonic` | `natural`, `artificial`, `pinch`, `tap`, `semi` or `feedback` |
| `trill` | the other fret |
| `strum`, `roll` | `down` (towards the highest string) or `up`; `roll` if spread out |

Files written without `techniques` have it added from their chart when Jammy Band
opens them.

Bars are in the order they are heard: a repeated bar appears once per pass and
one the record skips is absent. Lane 0 is the lowest string. `lyrics` is
optional, one entry a line; a word's text ends in a space unless the next one
joins on. A part with `"suggested": true` has fingering worked out by software,
from a chart that gave none. `package/sync.py`
writes it on the Mac, `mobile/web/chart.js` on a phone.
`tools/add_sync.py OUTDIR Saves/*.mka` adds it to copies of older saves; without
it the phone works it out itself on first open, in a few seconds.

Jammy Band on a phone or in a browser reads every kind of chart above. On the Mac it
reads only .gp3, .gp4 and .gp5 so far.

Attachment order is stable, which is what makes `jammyband_selected_tab`'s index
meaningful.

### Codecs

| quality | codec | per-stem bitrate (kbps) | size |
| --- | --- | --- | --- |
| Compact | Opus | bass 32 · vocals 48 · drums 88 · other 88 | ~2 MB/min |
| **Balanced** (default) | Opus | bass 48 · vocals 64 · drums 136 · other 136 | ~3 MB/min |
| High | Opus | bass 56 · vocals 80 · drums 188 · other 188 | ~4 MB/min |
| Lossless | FLAC | — | ~21 MB/min |

**Bitrate is allocated per stem, not spread evenly**, because the four are
nowhere near equally hard to code. Measured across three real songs by log-mel
similarity against demucs' own output: a bass stem is already at 0.9992 at
32 kbps and gains nothing above it, vocals saturate almost as early, while
drums and *other* are still improving at 192 kbps. Allocating accordingly beat
an even split at every size — tuned at 384 kbps total scored 0.9988 against a
uniform 128k-per-stem at 512 kbps scoring 0.9986, so it buys back a quarter of
the disk *and* improves the worst stem.

Worth knowing when choosing: a YouTube source is a 128 kbps AAC stream, so
even Balanced spends three times the source's rate across four files. High and
Lossless are for re-processing the stems later, not for the ear.

**Opus always resamples 44.1 kHz to 48 kHz** — its bitstream only runs at
8/12/16/24/48 kHz. Readers ask for 44100 back so callers never see it, but
that resample is real error on top of the lossy coding, and it is the honest
argument for Lossless existing at all: FLAC stays at 44100 exactly.

### Tags

Format-level tags, all prefixed `jammyband_`:

| tag | meaning |
| --- | --- |
| `jammyband_format_version` | currently `2` |
| `jammyband_stems` | `separated` or `mix` |
| `jammyband_source` | where the audio came from (a YouTube title, a filename) |
| `jammyband_part_index` | which track of the chart was last selected |
| `jammyband_selected_tab` | index of the attachment that loads first |
| `jammyband_tab_filename` | that attachment's original name |
| `jammyband_lossless` | `1` for FLAC, `0` otherwise |
| `jammyband_quality` | the preset id used |

Plus standard Matroska `title` and `artist`.

The app has been renamed twice. Files from before carry the same tags under
`buzzard_` or `bassjam_`, and may name the timing `buzzard-sync.json`. Readers
accept all of them; writers emit `jammyband_`.

---

## Writing one safely

Two rules, both learned by losing files.

**Write to a unique temp name in the destination folder, then rename.** The
temp name must not be derived from the target: `<target>.mka.tmp` is the same
path for every save of the same song, so a second save starting while the
first is still muxing puts two ffmpeg processes on one file. The result is a
structurally broken Matroska that reports a plausible duration from its header
and then fails inside it — `Length 5 indicated by an EBML number's first
byte`, `element exceeds containing master element`. Two of those reached a
real save folder before this was found.

**Verify before publishing.** Probe the temp file and seek-check it before the
rename. It costs a header read and a seek, and it is the difference between a
bad mux being discarded and it becoming the copy the user is relying on.

## Reading one safely

**Stop at the end of the Segment.** A save rewritten in place over a longer one
can carry the old file's tail after it. ffmpeg ignores that; a parser that
reads on reports a perfectly good song as damaged.

**Truncation is invisible to a header read.** Measured on a real multi-tab
save cut to 30%, 50%, 70%, 90% and 98% of its length: every one still reported
four stems, both attachments and a plausible duration, with ffprobe exiting 0
and saying nothing. ffmpeg writes the header and the attachments up front, so
everything a header read consults survives the cut. Seek to the far end and
read a little — it decodes nothing and costs about the same as the header read
(~21 ms measured).

**Do not move a file you merely failed to read.** A single probe failure once
relocated two perfectly good saves; both read back cleanly afterwards, so the
failure had been transient, and by then they were out of the library. A save
costs a download and a separation to rebuild. Report what you could not read
and leave it where it is.
