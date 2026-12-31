"""Send one recording to a running MKA Maker and wait for its four parts.

    python tools/split_once.py song.flac [http://localhost:8420]
"""
import json
import sys
import time
import urllib.request
from pathlib import Path

base = sys.argv[2] if len(sys.argv) > 2 else "http://localhost:8420"
song, start = Path(sys.argv[1]).read_bytes(), time.time()


def call(path, **kw):
    return urllib.request.urlopen(urllib.request.Request(f"{base}/api/{path}", **kw)).read()


job = json.loads(call(f"jobs?parts=mix:{len(song)}", data=song, method="POST"))["id"]
while (state := json.loads(call(f"jobs/{job}")))["state"] in ("waiting", "working"):
    time.sleep(1)
if state["state"] != "done":
    sys.exit(state["error"])
for name in ("drums", "bass", "other", "vocals"):
    print(name, len(call(f"jobs/{job}/{name}.audio")), "bytes")
call(f"jobs/{job}", method="DELETE")
print(f"{time.time() - start:.0f} s")
