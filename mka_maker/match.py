"""Which chart belongs to which recording, going by names.

A title alone is not an identification: Megadeth and Steely Dan both have a
"Black Friday". So the artist has to agree as well, compared word by word,
because archives file people back to front ("Marley, Bob"). What this returns is
only a shortlist. batch.py then compares lengths, and lining the chart up with
the recording has the last word.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from difflib import SequenceMatcher
from pathlib import Path

from .discover import _split_artist_title

SMALL = {"the", "a", "an", "and", "of", "feat", "ft", "featuring", "with", "his", "her", "band", "orchestra"}
# Another version of a song is played differently, so it ranks lower.
VERSIONS = {"live", "acoustic", "unplugged", "demo", "remix", "instrumental", "karaoke", "cover", "session", "sessions"}
FORMATS = (".gp", ".gpx", ".gp5", ".gp4", ".gp3", ".mid", ".midi")  # best first, for ties
UNKNOWN_ARTIST = 75  # the most a match can score when either side names no artist


def plain(text: str) -> str:
    text = unicodedata.normalize("NFKD", text.replace("ß", "ss").replace("ø", "o").replace("Ø", "O"))
    text = "".join(c for c in text if not unicodedata.combining(c)).lower().replace("_", " ").replace("&", " and ")
    text = re.sub(r"['’`´]", "", text)
    return " ".join(re.sub(r"[^\w]+", " ", text).split())


@dataclass(frozen=True)
class Name:
    title: str
    artists: tuple[frozenset, ...]  # what might name the artist, likeliest first
    versions: frozenset
    numbers: frozenset
    sure: bool = True       # False: the artist is only a guess, from a folder
    swapped: bool = False   # read as "Title - Artist", which only the artist can confirm

    @property
    def tight(self) -> str:
        return self.title.replace(" ", "")


def _artist(text: str) -> frozenset:
    words = plain(text).split()
    return frozenset(w for w in words if w not in SMALL) or frozenset(words)


def name_of(title: str, artists=()) -> Name:
    """`artists`, likeliest first; the wrong ones do no harm if a right one is there."""
    # "Song (Live)", "Song [2011 Remaster]", "Song (2)": not the song's name.
    extra = " ".join(re.findall(r"[(\[{]([^)\]}]*)[)\]}]", title))
    bare = re.sub(r"[(\[{][^)\]}]*[)\]}]", " ", title)
    tail = re.search(r"\s-\s((?:.*\b)?(?:remaster(?:ed)?|live|acoustic|demo|remix|mono|stereo|version|edit|mix)\b.*)$", bare, re.I)
    if tail:
        extra, bare = f"{extra} {tail[1]}", bare[:tail.start()]
    bare = re.sub(r"\s(?:feat|ft|featuring)\b\.?.*$", "", bare, flags=re.I)
    bare = re.sub(r"[\s_]+(?:ver(?:sion)?|v)[\s_.]*\d+$", "", bare, flags=re.I)
    words = plain(bare) or plain(title)
    seen = {*words.split(), *plain(extra).split()}
    found = [a for a in map(_artist, artists) if a]
    return Name(words, tuple(dict.fromkeys(found)), frozenset(seen & VERSIONS), frozenset(re.findall(r"\d+", words)))


def chart_names(path: Path, root: Path) -> list[Name]:
    """What a chart's file and folder names say it is. More than one reading if unclear."""
    artist, title = _split_artist_title(path.stem.replace("_", " ") if " " not in path.stem else path.stem)
    if artist:
        # Some people write "Title - Artist".
        return [name_of(title, [artist]), replace(name_of(artist, [title]), swapped=True)]
    return [replace(name_of(title, folders(path, root)), sure=False)]


def folders(path: Path, root: Path) -> list[str]:
    """The folders between a file and where the search began, nearest first."""
    try:
        above = path.relative_to(root).parts[:-1]
    except ValueError:
        above = ()
    out = []
    for part in reversed(above[-3:]):
        artist, title = _split_artist_title(part)
        out += [artist] if artist else [title]
    return out


def _same_word(a: str, b: str) -> bool:
    return a == b or (min(len(a), len(b)) > 3 and SequenceMatcher(None, a, b).ratio() >= 0.8)


def artist_score(a: frozenset, b: frozenset) -> float:
    if sorted("".join(a)) == sorted("".join(b)):  # AC/DC and ACDC, R.E.M. and REM
        return 1.0
    few, many = sorted((a, b), key=len)
    # One name inside a longer one: "Bob Marley" and "Bob Marley & The Wailers".
    shared = sum(any(_same_word(w, v) for v in many) for w in few) / len(few)
    if len(few) == 1 and len(many) > 1:
        shared *= 0.6  # but "Black" is hardly "Black Sabbath"
    return shared


def title_score(a: Name, b: Name) -> float:
    if a.tight == b.tight:
        return 1.0
    if a.numbers != b.numbers:  # "Study No. 3" is not "Study No. 4"
        return 0.0
    letters = SequenceMatcher(None, a.tight, b.tight, autojunk=False).ratio()
    x, y = set(a.title.split()) - SMALL, set(b.title.split()) - SMALL
    words = len(x & y) / len(x | y) if x | y else 0.0
    if min(len(a.tight), len(b.tight)) < 8 and letters < 0.85:  # "Creep" is not "Creed"
        letters = 0.0
    return max(letters, words)


def score(song: Name, chart: Name, any_artist: bool = False) -> int:
    """0 to 100."""
    title = title_score(song, chart)
    if title < 0.75:
        return 0
    artist = max((artist_score(a, b) for a in song.artists for b in chart.artists), default=0.0)
    # A folder may be called "GP4": it can confirm an artist, not rule one out.
    known = song.artists and chart.artists and (artist >= 0.6 or (song.sure and chart.sure))
    if chart.swapped and artist < 0.6:
        return 0
    if any_artist and artist < 0.6:
        total = 100 * title - 10
    elif not known:
        total = min(UNKNOWN_ARTIST, 100 * title)
    elif artist < 0.6:
        return 0
    else:
        total = 60 * title + 40 * artist
    return max(0, round(total - (8 if song.versions != chart.versions else 0)))


class Charts:
    """Every chart under a folder, looked up by roughly what it's called."""

    def __init__(self, root: Path, paths: list[Path]):
        self.paths = paths
        self.entries: list[tuple[Path, Name]] = [(p, n) for p in paths for n in chart_names(p, root) if n.title]
        self.having: dict[str, list[int]] = defaultdict(list)
        self.sizes = []
        for i, (_, name) in enumerate(self.entries):
            grams = self._grams(name.tight)
            self.sizes.append(len(grams))
            for g in grams:
                self.having[g].append(i)

    @staticmethod
    def _grams(text: str) -> set[str]:
        text = f"^{text}$"
        return {text[i:i + 3] for i in range(max(1, len(text) - 2))}

    def find(self, song: Name, any_artist: bool = False) -> list[tuple[int, Path]]:
        """[(score, chart)], best first."""
        grams = self._grams(song.tight)
        shared = Counter(i for g in grams for i in self.having.get(g, ()))
        best: dict[Path, int] = {}
        for i, n in shared.items():
            if 2 * n / (len(grams) + self.sizes[i]) < 0.4:
                continue
            path, name = self.entries[i]
            got = score(song, name, any_artist)
            if got > best.get(path, 0):
                best[path] = got
        order = {s: i for i, s in enumerate(FORMATS)}
        return sorted(((s, p) for p, s in best.items()), key=lambda x: (-x[0], order.get(x[1].suffix.lower(), 9), str(x[1])))
