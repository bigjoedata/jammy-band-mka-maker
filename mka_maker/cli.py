"""Command line: `mka-maker` opens the page; `mka-maker <input> [-o out]` packs
a folder as it is, without splitting; `mka-maker --check <file>` inspects one."""

from __future__ import annotations

import argparse
import sys
import threading
import webbrowser
from pathlib import Path

from . import __version__, batch
from .check import check
from .discover import find_jobs, output_name
from .ffmpeg import ToolError, ffmpeg_path
from .mka import DEFAULT_QUALITY, QUALITIES, PackageError, convert
from .separate import available, describe
from .server import serve


def _describe(job) -> str:
    bits = [f"{len(job.tabs)} tab" + ("" if len(job.tabs) == 1 else "s")]
    if job.cover:
        bits.append("cover")
    return ", ".join(bits)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mka-maker",
        description=(
            "With no arguments, opens the MKA Maker page. Given audio files or "
            "folders, packs each song with every Guitar Pro chart beside it "
            "and its cover, without splitting or timing it."
        ),
        epilog=(
            "To match a folder of charts to a folder of music, split and line up "
            "every song: mka-maker batch --help. "
            "Give it a single file or a folder of song folders. With no -o, "
            "each .mka is written beside its source."
        ),
    )
    parser.add_argument("inputs", nargs="*", type=Path,
                        help="audio files, or folders to search")
    parser.add_argument("-o", "--out", type=Path, default=None,
                        help="output folder (default: beside each source)")
    parser.add_argument(
        "-q", "--quality", default=DEFAULT_QUALITY, choices=list(QUALITIES),
        help=("source: remux without re-encoding, no second lossy generation "
              "(default). compact/balanced/high: Opus. lossless: FLAC."))
    parser.add_argument("--no-recurse", action="store_true",
                        help="do not search subfolders")
    parser.add_argument("-f", "--force", action="store_true",
                        help="overwrite existing .mka files")
    parser.add_argument("-n", "--dry-run", action="store_true",
                        help="list what would be written, and write nothing")
    parser.add_argument("--check", action="store_true",
                        help="say what is in these .mka files, and what is wrong")
    parser.add_argument("--host", default="127.0.0.1", help="for the page (default: %(default)s, this computer only)")
    parser.add_argument("--port", type=int, default=8420, help="for the page (default: %(default)s)")
    parser.add_argument("--no-browser", action="store_true", help="start the page without opening it")
    parser.add_argument("--version", action="version", version=__version__)
    return parser


def _check(paths: list[Path]) -> int:
    bad = 0
    for path in paths:
        facts, wrong = check(path)
        print(path.name, *(f"  {f}" for f in facts), *(f"  WRONG: {w}" for w in wrong), sep="\n")
        bad += bool(wrong)
    return 1 if bad else 0


def _serve(args) -> int:
    ffmpeg_path()  # say so now if it is missing
    try:
        server = serve(args.host, args.port)
    except OSError as exc:
        print(f"can't use port {args.port}: {exc.strerror}. Try --port {args.port + 1}", file=sys.stderr)
        return 1
    url = f"http://localhost:{args.port}/"
    print(f"MKA Maker is at {url}  (Ctrl-C to stop)")
    print(f"Splitting with: {describe()}" if available() else "Demucs isn't installed, so recordings can't be split. See the README.")
    if not args.no_browser:
        threading.Timer(0.3, webbrowser.open, [url]).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["batch"]:
        parser = argparse.ArgumentParser(
            prog="mka-maker batch",
            description="Match a folder of charts to a folder of music, and make a song file from every pair. Never replaces a file unless told to.")
        batch.add_arguments(parser)
        return batch.main(parser.parse_args(argv[1:]))
    args = build_parser().parse_args(argv)
    if args.check:
        return _check(args.inputs)
    if not args.inputs:
        return _serve(args)

    jobs = []
    for path in args.inputs:
        if not path.exists():
            print(f"not found: {path}", file=sys.stderr)
            return 2
        jobs.extend(find_jobs(path, recursive=not args.no_recurse))

    if not jobs:
        print("no audio files found", file=sys.stderr)
        return 1

    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)

    written = skipped = failed = 0
    for job in jobs:
        dest = (args.out or job.audio.parent) / output_name(job)
        if dest.exists() and not args.force:
            print(f"  skip  {dest.name} (exists; -f to overwrite)")
            skipped += 1
            continue
        if args.dry_run:
            print(f"  would write  {dest}  [{_describe(job)}]")
            continue
        print(f"  {job.name}  [{_describe(job)}] ... ", end="", flush=True)
        try:
            convert(job, dest, quality=args.quality)
        except (PackageError, ToolError) as exc:
            # One bad file must not end a batch: the point of a batch tool is
            # that it gets through the other 99.
            print("failed")
            print(f"        {exc}", file=sys.stderr)
            failed += 1
            continue
        size_mb = dest.stat().st_size / (1 << 20)
        print(f"{dest.name}  ({size_mb:.1f} MB)")
        written += 1

    if args.dry_run:
        print(f"\n{len(jobs)} song(s) would be packaged")
        return 0
    print(f"\n{written} written, {skipped} skipped, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
