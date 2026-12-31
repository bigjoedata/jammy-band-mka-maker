"""Copy the parts of the Jammy Band player this tool shares with it.

    python tools/sync_player.py ../bassjam

Reading a chart, finding where its bars fall in a recording, and writing the
.mka are the player's own code, unchanged. That is what makes a file from here
the same as one saved by the app. Run this after any of them change there.
"""
import re
import shutil
import sys
from pathlib import Path

LIB = Path(__file__).resolve().parent.parent / "mka_maker" / "web" / "lib"
START = ("make.js", "align-worker.js")


def main(player: Path) -> None:
    source, todo, done = player / "mobile" / "web", list(START), set()
    shutil.rmtree(LIB, ignore_errors=True)
    (LIB / "vendor").mkdir(parents=True)
    while todo:
        name = todo.pop()
        if name in done:
            continue
        done.add(name)
        text = (source / name).read_text()
        (LIB / name).write_text(text)
        todo += re.findall(r'from "\./([\w-]+\.js)"', text)
    for name in ("alphaTab.min.js", "LICENSE"):
        if (player / "ui" / "web" / "vendor" / name).exists():
            shutil.copy(player / "ui" / "web" / "vendor" / name, LIB / "vendor" / name)
    shutil.copy(player / "docs" / "mka-format.md", LIB.parents[2] / "docs" / "mka-format.md")
    print("copied", *sorted(done))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
