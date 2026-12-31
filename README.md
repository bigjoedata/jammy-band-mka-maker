# Jammy Band MKA Maker

Turns a chart and a recording into one song file for [Jammy Band](https://jammyband.com),
with the drums, bass, vocals and everything else on separate tracks, so you can
turn a part down and play it yourself.

Drag in either of these, or [point it at whole folders](#do-a-whole-folder), and save the `.mka` that comes out:

- **A chart and a recording**: Guitar Pro (`.gp`, `.gpx`, `.gp3`–`.gp5`) or MIDI,
  plus an MP3, FLAC, M4A, WAV or anything else ffmpeg reads.
- **A feedpak**, which already has the separate tracks and the notes in it.

The result opens in Jammy Band on a phone, a tablet or the web. The Mac app shows
only `.gp3`, `.gp4` and `.gp5` charts so far, so use one of those if you need it there.

Everything happens on your own computer. Nothing is uploaded, and the working
copies are deleted once your song is made. Use recordings and charts you have
the right to use.

## Use it in your browser

Nothing to install: **[jammyband.com/maker](https://jammyband.com/maker/)**. It's
this same page, with your browser doing the splitting, so a song takes from one
to several minutes depending on your computer. Run it yourself to use your
graphics card fully, or to make a lot of songs.

## Run it yourself

It opens at <http://localhost:8420>. The first song downloads the Demucs model,
about 80 MB.

### Mac (uses the Apple GPU)

```bash
brew install ffmpeg uv
uvx --python 3.12 --from "mka-maker[split] @ git+https://github.com/bigjoedata/jammy-band-mka-maker" mka-maker
```

Run it this way rather than in Docker: containers on a Mac can't reach the GPU,
so Docker there uses the processor only.

### Docker

```bash
git clone https://github.com/bigjoedata/jammy-band-mka-maker && cd jammy-band-mka-maker
docker compose --profile cuda up     # NVIDIA, GTX 16 series or newer
TORCH=cu126 docker compose --profile cuda up   # older NVIDIA cards, such as a GTX 1050
docker compose --profile rocm up     # AMD, on Linux
docker compose --profile cpu up      # no graphics card
```

- **NVIDIA** needs the [container toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
  On Unraid, install the Nvidia Driver plugin.
- **AMD** may need `RENDER_GID=$(getent group render | cut -d: -f3)` in front.

The bottom of the page says what is doing the splitting. If you expected a
graphics card and it says "processor only", the container can't see it.

### Linux or Windows without Docker

The Mac command works, with ffmpeg installed your usual way. `MKA_MAKER_DEVICE`
(`cuda`, `mps`, `cpu`) overrides what it picks.

## Sound quality

Pick one on the page, or with `--quality`. Each stem gets bits according to how
much it needs: cymbals a lot, a bass guitar very little.

| | size | for |
| --- | --- | --- |
| Compact | about 2 MB a minute | a phone that's nearly full |
| **Balanced** (recommended) | about 3 MB a minute | almost everyone |
| High | about 4 MB a minute | good headphones |
| Lossless | about 20 MB a minute | keeping a master. Not on the website |

The splitting itself is what limits how a stem sounds, so more than Balanced
rarely helps.

## Do a whole folder

Point it at your charts and your music. It works out which belong together, and
splits and lines up every pair.

```bash
mka-maker batch --charts ~/Charts --music ~/Music --out ~/Songs --dry-run   # look first
mka-maker batch --charts ~/Charts --music ~/Music --out ~/Songs
mka-maker batch --feedpaks ~/Feedpaks --out ~/Songs
```

**It never replaces a file in the output folder**, whatever made it, unless you add
`--overwrite`. Songs already there are skipped before any work is done, so you can
stop it and run the same command later to carry on. Your charts and music are only read.

The page can do the same, under **Do a whole folder**.

| option | default | |
| --- | --- | --- |
| `--dry-run` | off | show the matches and write nothing |
| `--quality` | `balanced` | see above |
| `--match` | 80 | how alike the names must be, out of 100 |
| `--fit` | 50 | percent of the chart that must be found in the recording |
| `--any-artist` | off | match on title and length alone |
| `--limit N` | none | stop after N songs |
| `--overwrite` | off | replace files already there |

**How it matches.** Titles and artists come from the recording's tags, then its
name, then its folders. Spelling, accents, "Marley, Bob" and "(2011 Remaster)" don't
get in the way, but the artist has to agree: plenty of songs share a title. If no
artist is given on one side, a match scores 75 at most, so it needs `--match 75`. A
chart beside its recording, with the same name, always matches.
Next, the chart has to last about as long as the recording. Then up to three of the best
charts are lined up with it, and the one that fits is used, or none.

Each run leaves a report in the output folder, a `.csv` saying what became of every
song and why. Check the ones that say "only 80 of 120 bars found".

Expect around half a minute a song on an M4 Mac. Outside Docker, and without the
`split` extra, it also needs [Node.js](https://nodejs.org) 20.19 or newer.

**In Docker**, set the folders and use their names inside the container:

```bash
mkdir -p ~/Songs
export CHARTS=~/Charts MUSIC=~/Music SONGS=~/Songs
docker compose --profile cuda run --rm cuda \
  mka-maker batch --charts /charts --music /music --out /songs
```

If it can't write to `/songs`, that folder belongs to another user. Add
`--user "$(id -u):$(id -g)" -e HOME=/tmp -e TORCH_HOME=/tmp/models` after `--rm`.

## How well it works

- **Speed.** For a 3:38 song, splitting took about 20 seconds on an M4 Mac and 35 on
  an NVIDIA GTX 1050 Ti, using under 1 GB of the card's memory.
- **Timing.** A recording with known bar times, played 4% faster than its MIDI
  file, came out with bars a median of 36 ms from the truth, 64 ms at worst. That
  one is synthesized; real recordings vary.
- **When it isn't sure, it says so**, and tells you if much of the chart wasn't
  found in the recording. A different version of the song is the usual reason.
- **Splitting isn't perfect.** Expect a little of one instrument in another's track.

It has been run on Apple and NVIDIA GPUs. The AMD image is built automatically, but
nobody has tried it on a real card yet.

## The format is open

An `.mka` is ordinary Matroska audio: VLC plays it, and `ffprobe` lists what's
inside. Jammy Band adds the charts as attachments, a small JSON file saying when
each bar falls, and a few tags. **[docs/mka-format.md](docs/mka-format.md)** has
all of it, and anyone may read or write it.

```bash
mka-maker --check song.mka
```

```
Drunken Sailor.mka
  Drunken Sailor  (1:10)
  audio: drums, bass, other, vocals (opus)
  charts: sailor.mid
  timing: 33 bars, 2 parts, 32 lines of words
```

It exits with an error if something is wrong with the file, so other tools can
test against it.

## Packing without splitting

Given files or folders, it packs without the page. This doesn't split or time
anything, so it needs only ffmpeg, and Jammy Band does those on opening.

```bash
mka-maker ~/Music/Practice -o ~/Music/Packed
```

It expects a folder per song, with any charts and a cover beside the recording.
Titles come from the recording's tags, then its name. By default the audio is
copied as it is, not compressed a second time. `mka-maker --help` lists the rest.

## Working on it

```bash
pip install -e ".[dev]" numpy && pytest
```

Everything in `mka_maker/web` is shared with the Jammy Band player and with
jammyband.com, which is why files from all three agree. It's copied here from
the player by a script, so please open an issue rather than a pull request for it.

MIT. [alphaTab](https://alphatab.net), in `web/lib/vendor`, is MPL-2.0. The
sample song is CC0; [docs/sample.md](docs/sample.md) says how it was made.
Splitting is by [Demucs](https://github.com/adefossez/demucs).
