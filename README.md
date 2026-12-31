# Jammy Band MKA Maker

Turns a chart and a recording into one song file for [Jammy Band](https://jammyband.com),
with the drums, bass, vocals and everything else on separate tracks, so you can
turn a part down and play it yourself.

Drag in either of these, and save the `.mka` that comes out:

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

## Packing a whole folder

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
