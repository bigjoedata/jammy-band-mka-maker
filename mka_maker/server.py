"""The page, and the one job a browser can't do for itself: splitting audio.

The page (web/) reads the chart, lines it up and writes the .mka. It sends the
recording here and gets back four stems, along with a small copy of the audio
to line the chart up against. Nothing is kept: a job's files are deleted when
the page has them, or after an hour.
"""

from __future__ import annotations

import ipaddress
import json
import os
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from . import __version__, separate
from .ffmpeg import ToolError, ffmpeg_path

WEB = Path(__file__).resolve().parent / "web"
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".png": "image/png", ".webp": "image/webp", ".opus": "audio/ogg", ".flac": "audio/flac", ".mjs": "text/javascript; charset=utf-8"}
LIMIT = 1 << 30     # bytes in one song
KEEP = 3600         # seconds an uncollected job lasts
LISTEN_RATE = 12000  # what lib/align.js takes


class Job:
    def __init__(self, parts: list[tuple[str, int]], quality: str = "balanced"):
        self.id = uuid.uuid4().hex
        self.parts = parts                       # [(stem or "mix", bytes)], in the order sent
        self.quality, self.suffix = quality, ""
        self.dir = Path(tempfile.mkdtemp(prefix="mka-maker-"))
        self.state, self.progress, self.error, self.tracks = "waiting", 0.0, "", []
        self.at = time.time()

    def remove(self) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)


class Jobs:
    def __init__(self):
        self.all: dict[str, Job] = {}
        self.queue: queue.Queue[Job] = queue.Queue()
        threading.Thread(target=self._work, daemon=True).start()

    def add(self, job: Job) -> None:
        for old in [j for j in self.all.values() if time.time() - j.at > KEEP and j.state in ("done", "failed")]:
            self.drop(old.id)
        self.all[job.id] = job
        self.queue.put(job)

    def drop(self, key: str) -> None:
        job = self.all.pop(key, None)
        if job:
            job.remove()

    def _work(self) -> None:
        while True:
            job = self.queue.get()
            if job.id not in self.all:  # given up on while it waited
                continue
            job.state = "working"
            try:
                files = [(name, job.dir / f"in{i}") for i, (name, _) in enumerate(job.parts)]
                job.suffix = process(files, job.dir, job.quality, lambda p, job=job: setattr(job, "progress", p))
                for _, path in files:
                    path.unlink()
                job.progress = 1.0
                job.state = "done"
            except ToolError as exc:
                job.state, job.error = "failed", str(exc)
            except Exception as exc:  # noqa: BLE001 - reported, and the queue goes on
                job.state, job.error = "failed", f"Splitting failed: {exc}"
            job.at = time.time()


def process(files: list[tuple[str, Path]], out: Path, quality: str = "balanced", progress=lambda share: None) -> str:
    """Split or pack [(stem or "mix", file)] into `out`: {stem}{suffix}, and
    what the chart is lined up against. Returns the suffix."""
    import numpy as np

    found: dict[str, list] = {}
    for name, path in files:
        found.setdefault(name, []).append(separate.decode(path))
    length = max(len(a) for group in found.values() for a in group)
    stems = {}
    for name, group in found.items():  # several instruments to one track: add them up
        total = np.zeros((length, 2), np.float32)
        for a in group:
            total[:len(a)] += a
        stems[name] = total
    if "mix" in stems:
        stems = separate.separate(stems["mix"], progress)
    rates = separate.QUALITY[quality]
    suffix = ".opus" if rates else ".flac"
    for name in separate.STEMS:
        audio = stems.get(name)
        if audio is None:
            audio = np.zeros((length, 2), np.float32)
        separate.encode(audio, out / f"{name}{suffix}", rates and rates[name])
        if name in ("bass", "other"):
            made = subprocess.run([ffmpeg_path(), "-v", "error", "-f", "f32le", "-ar", str(separate.RATE), "-ac", "2", "-i", "-",
                                   "-f", "f32le", "-ac", "1", "-ar", str(LISTEN_RATE), str(out / f"{name}.listen")],
                                  input=audio.astype("float32").tobytes(), capture_output=True)
            if made.returncode:
                raise ToolError(made.stderr.decode("utf-8", "replace"))
    return suffix


class Batches:
    """A whole folder at a time, for the page. One at once."""

    def __init__(self):
        self.lock, self.now, self.running, self.status = threading.Lock(), None, False, ""

    def start(self, asked: dict) -> None:
        from . import batch
        folders = {k: Path(asked[k]).expanduser() for k in ("charts", "music", "feedpaks", "out") if asked.get(k)}
        # Replacing files is for the command line only.
        options = batch.Options(**folders, match=int(asked.get("match", 80)), quality=asked["quality"], dry_run=bool(asked.get("dry_run")))
        if options.quality not in separate.QUALITY or not all(p.is_absolute() for p in folders.values()):
            raise batch.BatchError("Give each folder's full path, starting from the top.")
        with self.lock:
            if self.running:
                raise batch.BatchError("One is already running.")
            self.running, self.status = True, "Starting…"
            self.now = batch.Batch(options, self._tell)
        threading.Thread(target=self._run, args=(batch,), daemon=True).start()

    def _tell(self, text, share=None) -> None:
        self.status = f"{text}, {share:.0%}" if share is not None else f"{text}…"

    def _run(self, batch) -> None:
        now = self.now
        try:
            now.run()
            self.status = batch.summary(now)
            if now.done and not now.options.dry_run:
                self.status += f". Report: {batch.write_report(now.options.out, now.done)}"
        except Exception as exc:  # noqa: BLE001 - shown on the page
            self.status = str(exc)
        self.running = False

    def state(self) -> dict:
        now = self.now
        return {"running": self.running, "status": self.status, "total": now.total if now else 0,
                "done": [{"song": d.song, "state": d.state, "note": f"{SAID[d.state]}{f': {d.note}' if d.note else ''}"} for d in list(now.done)] if now else []}


SAID = {"made": "made", "matched": "matches", "skipped": "skipped", "unmatched": "no match", "failed": "failed"}


class Handler(BaseHTTPRequestHandler):
    jobs: Jobs
    batches: Batches | None  # None: folders are not for the page to touch
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if not self._ours():
            return self._refuse("not allowed", 403)
        path = unquote(urlparse(self.path).path)
        if path == "/api/info":
            return self._json({"version": __version__, "canSplit": separate.available(), "device": separate.describe(), "batch": bool(self.batches)})
        if path == "/api/batch" and self.batches:
            return self._json(self.batches.state())
        if path.startswith("/api/jobs/"):
            key, _, name = path[len("/api/jobs/"):].partition("/")
            job = self.jobs.all.get(key)
            if not job:
                return self._json({"error": "That job is gone. Start again."}, 404)
            if not name:
                return self._json({"state": job.state, "progress": round(job.progress, 3), "error": job.error,
                                   "ahead": sum(j.state in ("waiting", "working") and j.at < job.at for j in self.jobs.all.values())})
            allowed = {f"{s}.audio" for s in separate.STEMS} | {"bass.listen", "other.listen"}
            if job.state != "done" or name not in allowed:
                return self._json({"error": "not found"}, 404)
            return self._file(job.dir / name.replace(".audio", job.suffix))
        file = (WEB / (path.lstrip("/") or "index.html")).resolve()
        if WEB not in file.parents or not file.is_file():
            return self._json({"error": "not found"}, 404)
        return self._file(file)

    def do_POST(self):
        url = urlparse(self.path)
        size = int(self.headers.get("Content-Length") or 0)
        if not self._ours():
            return self._refuse("not allowed", 403)
        if url.path == "/api/batch":
            return self._batch(size)
        try:
            query = parse_qs(url.query)
            quality = query.get("quality", ["balanced"])[0]
            parts = [(n, int(b)) for n, _, b in (p.partition(":") for p in query["parts"][0].split(","))]
        except (KeyError, ValueError):
            return self._refuse("bad request", 400)
        names = {n for n, _ in parts}
        if url.path != "/api/jobs" or quality not in separate.QUALITY or not (names == {"mix"} or names <= set(separate.STEMS)) or any(b <= 0 for _, b in parts) or sum(b for _, b in parts) != size:
            return self._refuse("bad request", 400)
        if size > LIMIT:
            return self._refuse("That recording is too large (1 GB is the limit).", 413)
        if "mix" in names and not separate.available():
            return self._refuse("Demucs isn't installed here, so recordings can't be split.", 501)
        job = Job(parts, quality)
        for i, (_, length) in enumerate(parts):
            with open(job.dir / f"in{i}", "wb") as out:
                while length:
                    chunk = self.rfile.read(min(1 << 20, length))
                    if not chunk:
                        job.remove()
                        self.close_connection = True
                        return
                    out.write(chunk)
                    length -= len(chunk)
        self.jobs.add(job)
        self._json({"id": job.id})

    def _batch(self, size: int) -> None:
        # JSON can't be sent here by another site without asking first.
        if not self.batches or size > 1 << 16 or self.headers.get("Content-Type") != "application/json":
            return self._refuse("not allowed", 403)
        try:
            self.batches.start(json.loads(self.rfile.read(size)))
        except (KeyError, TypeError, ValueError):
            return self._json({"error": "bad request"}, 400)
        except RuntimeError as exc:
            return self._json({"error": str(exc)}, 400)
        self._json({})

    def _ours(self) -> bool:
        """Only this page may ask, not another site open in the same browser, nor
        one whose name has been pointed at this computer."""
        if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
            # Following a link here is fine; asking the API is not.
            if self.path.startswith("/api/") or self.command != "GET":
                return False
        host = (urlparse(f"//{self.headers.get('Host', '')}").hostname or "").rstrip(".")
        allowed = {h.strip().lower() for h in os.environ.get("MKA_MAKER_HOSTS", "").split(",")}
        try:
            ipaddress.ip_address(host)
            return True
        except ValueError:
            return "." not in host or host.endswith((".local", ".localhost")) or host in allowed

    def do_DELETE(self):
        if not self._ours():
            return self._refuse("not allowed", 403)
        if self.path == "/api/batch":
            if self.batches and self.batches.now:
                self.batches.now.stop()
            return self._json({})
        self.jobs.drop(self.path.rpartition("/")[2])
        self._json({})

    def _refuse(self, text: str, status: int) -> None:
        self.close_connection = True  # the body was not read
        self._json({"error": text}, status)

    def _json(self, value, status: int = 200) -> None:
        self._send(json.dumps(value).encode(), "application/json", status)

    def _file(self, path: Path) -> None:
        self._send(path.read_bytes(), TYPES.get(path.suffix, "application/octet-stream"))

    def _send(self, body: bytes, kind: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


def serve(host: str = "127.0.0.1", port: int = 8420) -> ThreadingHTTPServer:
    # The page may read and write folders only if nobody else can reach it, or
    # whoever runs it says so (compose.yaml does, for the folders it is given).
    private = host in ("127.0.0.1", "localhost", "::1") or os.environ.get("MKA_MAKER_BATCH") == "1"
    handler = type("Handler", (Handler,), {"jobs": Jobs(), "batches": Batches() if private else None})
    return ThreadingHTTPServer((host, port), handler)
