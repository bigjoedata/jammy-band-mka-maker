"""A folder of charts and a folder of music in, a folder of .mka files out.

Nothing already in the output folder is ever replaced unless that is asked for:
a song whose file is there is passed over before any work is done on it, and a
finished one is put in place by an operation that fails if the name was taken in
the meantime. One bad file never stops the rest.
"""

from __future__ import annotations

import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass, field, replace
from pathlib import Path

from . import match, separate, server
from .check import check
from .discover import _split_artist_title, is_audio
from .ffmpeg import ToolError, probe
from .mka import source_tags

WEB = Path(__file__).resolve().parent / "web"
QUALITIES = tuple(separate.QUALITY)
SHORTEST, LONGEST = 0.7, 1.45  # a chart's length over its recording's
TRIES = 3                      # charts tried against one recording


class BatchError(RuntimeError):
    """The batch can't start."""


@dataclass
class Options:
    out: Path
    charts: Path | None = None
    feedpaks: Path | None = None
    music: Path | None = None
    match: int = 80
    fit: int = 50
    quality: str = "balanced"
    limit: int = 0
    any_artist: bool = False
    dry_run: bool = False
    overwrite: bool = False


@dataclass
class Outcome:
    song: str
    state: str          # made, matched (dry run), skipped, unmatched or failed
    note: str = ""
    source: str = ""
    chart: str = ""
    score: int | str = ""
    bars: str = ""
    file: str = ""


@dataclass
class Batch:
    options: Options
    tell: object = lambda text, share=None: None  # what is happening now
    done: list[Outcome] = field(default_factory=list)
    total: int = 0
    stopped: threading.Event = field(default_factory=threading.Event)
    node: object = None

    def stop(self) -> None:
        self.stopped.set()

    def run(self, each=lambda outcome: None) -> list[Outcome]:
        o = self.options
        songs = self._feedpaks() if o.feedpaks else self._recordings()
        self.total = len(songs)
        if not o.dry_run:
            _make_folder(o.out)
        taken: dict[str, str] = {}
        worked = 0
        self.node = Node()
        try:
            for source, *rest in songs:
                if self.stopped.is_set() or (o.limit and worked >= o.limit):
                    break
                outcome = Outcome(song=source.stem, state="failed", source=str(source))
                try:
                    self._one(source, rest, outcome, taken)
                except (ToolError, BatchError) as exc:
                    outcome.state, outcome.note = "failed", str(exc)
                except Exception as exc:  # noqa: BLE001 - reported, and the rest go on
                    outcome.state, outcome.note = "failed", f"{type(exc).__name__}: {exc}"
                if self.stopped.is_set() and outcome.state == "failed":
                    break
                worked += outcome.state != "skipped"
                self.done.append(outcome)
                each(outcome)
        finally:
            self.node.close()
        return self.done

    # --- finding them ---------------------------------------------------------

    def _feedpaks(self) -> list[tuple]:
        return [(p,) for p in _files(self.options.feedpaks, (".feedpak",), "feedpaks")]

    def _recordings(self) -> list[tuple]:
        o = self.options
        if not o.charts or not o.music:
            raise BatchError("Give a folder of charts and a folder of music, or a folder of feedpaks.")
        self.tell("Looking for charts")
        charts = match.Charts(o.charts, _files(o.charts, match.FORMATS, "charts"))
        recordings = _files(o.music, None, "music")
        return [(p, charts) for p in recordings]

    # --- one song -------------------------------------------------------------

    def _one(self, source: Path, rest: list, outcome: Outcome, taken: dict[str, str]) -> None:
        o = self.options
        shortlist = []
        if rest:
            title, artist, name = song_names(source, o.music)
        else:
            said = self.node.ask({"do": "feedpak", "path": str(source)})
            title, artist = said["title"], said["artist"]
        outcome.song = " - ".join(x for x in (artist, title) if x)
        dest = o.out / file_name(artist, title)
        outcome.file = str(dest)

        # Before any work: is there already one, or did this run just make it?
        key = os.path.normcase(dest.name).casefold()
        if key in taken:
            outcome.state, outcome.note = "skipped", f"same name as {taken[key]}"
            return
        if not o.overwrite and os.path.lexists(dest):
            outcome.state, outcome.note = "skipped", "already in the output folder"
            return

        if rest:
            shortlist, why = self._shortlist(source, name, rest[0])
            if not shortlist:
                outcome.state, outcome.note = "unmatched", why
                return
            outcome.score, outcome.chart = shortlist[0][0], str(shortlist[0][1])
        taken[key] = source.name
        if o.dry_run:
            outcome.state = "matched"
            outcome.note = f"{Path(outcome.chart).name} ({outcome.score})" if rest else "would be converted"
            return
        try:
            self._make(source, shortlist, title, artist, dest, outcome)
        except BaseException:
            del taken[key]  # another copy of the song may do better
            raise

    def _shortlist(self, source: Path, name, charts) -> tuple[list, str]:
        o = self.options
        found = charts.find(name, o.any_artist)
        # A chart beside the recording, under the same name, was put there for it.
        beside = [p for p in charts.paths if p.parent == source.parent and p.stem.casefold() == source.stem.casefold()]
        if beside:
            found = [(100, p) for p in beside] + [f for f in found if f[1] not in beside]
        if not found:
            return [], "no chart with this name and artist"
        good = [f for f in found if f[0] >= o.match]
        if not good:
            return [], f"closest chart scores {found[0][0]}, below {o.match}: {found[0][1].name}"
        long = float(probe(source).get("format", {}).get("duration") or 0)
        out, off = [], []
        for points, path in good[:12]:
            try:
                chart = self.node.ask({"do": "chart", "path": str(path)})
            except ToolError as exc:
                off.append(f"{path.name}: {exc}")
                continue
            ratio = chart["seconds"] / long if long else 1
            if SHORTEST <= ratio <= LONGEST:
                out.append((points, path, abs(ratio - 1)))
            else:
                off.append(f"{path.name} lasts {_clock(chart['seconds'])}, the recording {_clock(long)}")
        # Names being equal, the nearest in length is likeliest the same version.
        out.sort(key=lambda x: (-x[0], x[2]))
        return [x[:2] for x in out[:TRIES]], f"no chart of the right length: {off[0]}" if off else ""

    def _make(self, source: Path, shortlist: list, title: str, artist: str, dest: Path, outcome: Outcome) -> None:
        o = self.options
        work = Path(tempfile.mkdtemp(prefix="mka-maker-"))
        # Beside where it is going, so that putting it in place is one step.
        handle, partial = tempfile.mkstemp(prefix=".mka-maker-", suffix=".partial", dir=o.out)
        os.close(handle)
        partial = Path(partial)
        try:
            ask = {"out": str(partial), "quality": o.quality}
            if shortlist:
                ask |= {"do": "pair", "charts": [str(p) for _, p in shortlist], "audio": str(source),
                        "known": {"title": title, "artist": artist}, "least": o.fit / 100}
            else:
                ask |= {"do": "pack", "path": str(source)}
            made = self.node.ask(ask, lambda files: self._split(files, work, outcome.song))
            wrong = check(partial)[1]
            if wrong:
                raise ToolError(f"The finished file isn't right: {wrong[0]}")
            place(partial, dest, o.overwrite)
        except FileExistsError:
            outcome.state, outcome.note = "skipped", "a file with this name appeared while it was being made"
            return
        finally:
            partial.unlink(missing_ok=True)
            shutil.rmtree(work, ignore_errors=True)
        outcome.state = "made"
        outcome.bars = f"{made['found']}/{made['bars']}"
        if shortlist:
            outcome.chart = made["chart"]
            outcome.score = next(s for s, p in shortlist if str(p) == made["chart"])
        notes = [Path(outcome.chart).name] if shortlist else []
        if made["found"] < 0.9 * made["bars"]:
            notes.append(f"only {made['found']} of {made['bars']} bars found")
        if made["approximate"]:
            notes.append("timing is a best guess")
        outcome.note = "; ".join(notes)

    def _split(self, files: list, work: Path, song: str) -> dict:
        def heard(share: float) -> None:
            if self.stopped.is_set():
                raise BatchError("Stopped.")
            self.tell(f"Splitting {song}", share)
        heard(0)
        suffix = server.process([(name, Path(path)) for name, path in files], work, self.options.quality, heard)
        self.tell(f"Lining up {song}")
        return {"tracks": [[s, str(work / f"{s}{suffix}")] for s in separate.STEMS],
                "bass": str(work / "bass.listen"), "other": str(work / "other.listen")}


# --- names and files ----------------------------------------------------------

def song_names(path: Path, root: Path) -> tuple[str, str, match.Name]:
    """A recording's title and artist, and what to look for."""
    try:
        meta = source_tags(path)
    except Exception as exc:  # noqa: BLE001 - whatever ffprobe made of it
        raise ToolError("This recording couldn't be read.") from exc
    artist, title = _split_artist_title(_unnumbered(path))
    above = match.folders(path, root)
    # With no artist anywhere else, the outermost folder is likeliest theirs.
    shown = meta.artist or artist or (above[-1] if above else "")
    title = meta.title or title
    sure = bool(meta.artist or artist)
    return title, shown, replace(match.name_of(title, [meta.artist, artist] if sure else above), sure=sure)


def _unnumbered(path: Path) -> str:
    """"01 Peg", "2-11 Peg" -> "Peg". But "99 Problems" is a name, unless what's
    beside it is numbered too."""
    found = re.match(r"(?:\d-)?(\d\d) +(?=\S)", path.stem)
    if found and (found[1][0] == "0" or found[0][1] == "-" or any(re.match(r"(?:\d-)?0\d ", p.name) for p in path.parent.iterdir())):
        return path.stem[found.end():]
    return path.stem


def file_name(artist: str, title: str) -> str:
    """Safe on any filesystem, including one shared with Windows."""
    name = " - ".join(x for x in (artist, title) if x)
    name = re.sub(r'[/\\:*?"<>|\x00-\x1f]', "_", name).strip(" .")
    while len(name.encode()) > 200:
        name = name[:-1].rstrip()
    if re.fullmatch(r"(?i)con|prn|aux|nul|com\d|lpt\d", name):
        name += "_"
    return f"{name or 'song'}.mka"


def place(partial: Path, dest: Path, overwrite: bool = False) -> None:
    """Give a finished file its name. FileExistsError if something has it."""
    os.chmod(partial, 0o644)
    if overwrite:
        os.replace(partial, dest)
        return
    try:
        os.link(partial, dest)  # refuses if the name is taken, whatever else is running
        return
    except FileExistsError:
        raise
    except OSError:
        pass  # memory cards and some network drives have no links
    with open(dest, "xb") as out:  # so does this
        try:
            with open(partial, "rb") as made:
                shutil.copyfileobj(made, out, 1 << 20)
        except BaseException:
            out.close()
            dest.unlink(missing_ok=True)
            raise


def write_report(folder: Path, done: list[Outcome]) -> Path:
    """What happened to every song, as a spreadsheet can read it."""
    name = f"mka-maker report {time.strftime('%Y-%m-%d %H%M%S')}"
    for n in range(1, 1000):
        path = folder / f"{name}{f' ({n})' if n > 1 else ''}.csv"
        try:
            with open(path, "x", newline="", encoding="utf-8-sig") as out:
                rows = csv.writer(out)
                rows.writerow(["result", "song", "note", "match", "bars found", "chart", "source", "file"])
                for d in done:
                    rows.writerow([_cell(x) for x in (d.state, d.song, d.note, d.score, d.bars, d.chart, d.source, d.file)])
            return path
        except FileExistsError:
            continue
    raise BatchError("The report couldn't be written.")


def _cell(value) -> str:
    text = str(value)
    # A spreadsheet runs what starts with these, and turns 3/4 into a date.
    return f"'{text}" if text[:1] in ("=", "+", "-", "@") or re.fullmatch(r"\d+/\d+", text) else text


def _files(folder: Path, suffixes, what: str) -> list[Path]:
    folder = Path(folder)
    if not folder.is_dir():
        raise BatchError(f"There's no folder at {folder}")
    out = []
    for at, dirs, names in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for n in sorted(names):
            p = Path(at) / n
            if not n.startswith(".") and (p.suffix.lower() in suffixes if suffixes else is_audio(p)):
                out.append(p)
    if not out:
        raise BatchError(f"No {what} found in {folder}")
    return out


def _make_folder(folder: Path) -> None:
    try:
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=folder):
            pass
    except OSError as exc:
        raise BatchError(f"Can't write to {folder}: {exc.strerror}") from exc


def _clock(seconds: float) -> str:
    return f"{int(seconds) // 60}:{int(seconds) % 60:02d}"


# --- the page's code, run without a page ----------------------------------------

def find_node() -> str:
    """Node 20.19 or newer. The "split" extra brings one."""
    found = [os.environ.get("MKA_MAKER_NODE")]
    try:
        import nodejs_wheel
        root = Path(nodejs_wheel.__file__).parent
        found += [str(p) for p in (root / "bin" / "node", root / "node.exe") if p.is_file()]
    except ImportError:
        pass
    for path in [*found, shutil.which("node")]:
        if not path:
            continue
        try:
            said = subprocess.run([path, "--version"], capture_output=True, text=True).stdout
        except OSError:
            continue
        version = tuple(int(x) for x in re.findall(r"\d+", said)[:2])
        if version >= (20, 19):
            return path
    raise BatchError("Doing a whole folder needs Node.js 20.19 or newer: https://nodejs.org")


class Node:
    """batch.mjs, started when first needed and again if it dies."""

    def __init__(self):
        self.path, self.process, self.said = find_node(), None, deque(maxlen=20)

    def ask(self, job: dict, split=None) -> dict:
        if self.process is None or self.process.poll() is not None:
            self.process = subprocess.Popen(
                [self.path, "--max-old-space-size=4096", str(WEB / "batch.mjs")], text=True, encoding="utf-8",
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=True)  # Ctrl-C is for us to deal with
            threading.Thread(target=self._drain, args=(self.process.stderr,), daemon=True).start()
        self._send(job)
        while True:
            line = self.process.stdout.readline()
            if not line:
                self.close()
                raise ToolError("Node stopped unexpectedly. " + " ".join(list(self.said)[-3:]))
            answer = json.loads(line)
            if "error" in answer:
                raise ToolError(answer["error"])
            if "result" in answer:
                return answer["result"]
            try:
                self._send(split(answer["split"]))
            except BaseException:
                self.close()  # it is still waiting for an answer it won't get
                raise

    def _send(self, message: dict) -> None:
        try:
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()
        except OSError:
            pass  # reading will say so

    def _drain(self, stream) -> None:
        for line in stream:
            self.said.append(line.strip())

    def close(self) -> None:
        if self.process:
            self.process.kill()
            self.process.wait()
            self.process = None


# --- the command ----------------------------------------------------------------

def add_arguments(parser) -> None:
    where = parser.add_argument_group("folders (subfolders are searched too)")
    where.add_argument("--charts", type=Path, metavar="DIR", help="Guitar Pro and MIDI files")
    where.add_argument("--music", type=Path, metavar="DIR", help="the recordings, to go with --charts")
    where.add_argument("--feedpaks", type=Path, metavar="DIR", help="feedpaks, instead of --charts and --music")
    where.add_argument("--out", "-o", type=Path, metavar="DIR", required=True, help="where the .mka files go")
    how = parser.add_argument_group("options")
    how.add_argument("--dry-run", "-n", action="store_true", help="show what would be matched, and write nothing")
    how.add_argument("--quality", "-q", default="balanced", choices=QUALITIES,
                     help="compact ~2, balanced ~3, high ~4, lossless ~20 MB a minute (default: %(default)s)")
    how.add_argument("--match", type=int, default=80, metavar="0-100",
                     help="how alike the names must be (default: %(default)s). Without an artist on both sides, a match scores 75 at most")
    how.add_argument("--fit", type=int, default=50, metavar="0-100",
                     help="how much of the chart, in percent, must be found in the recording (default: %(default)s)")
    how.add_argument("--any-artist", action="store_true", help="match on title and length alone. Expect some wrong songs")
    how.add_argument("--limit", type=int, default=0, metavar="N", help="stop after N songs. Run again for the next N")
    how.add_argument("--overwrite", action="store_true", help="replace files already in the output folder. Off unless you ask")


def main(args) -> int:
    if bool(args.feedpaks) == bool(args.charts or args.music) or bool(args.charts) != bool(args.music):
        print("Give --charts and --music, or --feedpaks alone.", file=sys.stderr)
        return 2
    if not args.dry_run and not args.feedpaks and not separate.available():
        print("Demucs isn't installed, so recordings can't be split. See the README.", file=sys.stderr)
        return 1
    options = Options(**{k: getattr(args, k) for k in Options.__dataclass_fields__})
    live = sys.stdout.isatty()

    def tell(text, share=None):
        if live:
            print(f"\r\033[K  {text}{f'  {share:.0%}' if share is not None else '…'}"[:shutil.get_terminal_size().columns + 4], end="", flush=True)

    batch = Batch(options, tell)

    def each(d: Outcome) -> None:
        print(f"{chr(13) + chr(27) + '[K' if live else ''}[{len(batch.done)}/{batch.total}] {d.state:9} {d.song}{f'  ({d.note})' if d.note else ''}", flush=True)

    try:
        batch.run(each)
    except BatchError as exc:
        print(exc, file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\nStopped. Run the same command to carry on where it left off.")
    print(summary(batch))
    if batch.done and not options.dry_run:
        print(f"Report: {write_report(options.out, batch.done)}")
    return 1 if any(d.state == "failed" for d in batch.done) else 0


def summary(batch: Batch) -> str:
    counts = {s: sum(d.state == s for d in batch.done) for s in ("matched", "made", "skipped", "unmatched", "failed")}
    said = {"matched": "matched", "made": "made", "skipped": "skipped", "unmatched": "without a matching chart", "failed": "failed"}
    left = batch.total - len(batch.done)
    return ", ".join([f"{n} {said[s]}" for s, n in counts.items() if n] + ([f"{left} not looked at"] if left else [])) or "Nothing to do"
