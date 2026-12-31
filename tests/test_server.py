"""The page's server, with the model stood in for: Demucs is a big install, and
what is ours is everything around it."""

import json
import threading
import time
import urllib.error
import urllib.request

import pytest

np = pytest.importorskip("numpy")
from mka_maker import separate, server  # noqa: E402


@pytest.fixture
def base(monkeypatch):
    monkeypatch.setattr(separate, "available", lambda: True)
    monkeypatch.setattr(separate, "describe", lambda: "test")
    monkeypatch.setattr(separate, "separate", lambda audio, progress: {s: audio / 4 for s in separate.STEMS})
    httpd = server.serve(port=0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


def call(url, **kw):
    with urllib.request.urlopen(urllib.request.Request(url, **kw)) as res:
        return res.read()


def refused(url, **kw):
    with pytest.raises(urllib.error.HTTPError) as err:
        call(url, **kw)
    return err.value.code


def run(base, parts, body):
    job = json.loads(call(f"{base}/api/jobs?parts={parts}", data=body, method="POST"))["id"]
    for _ in range(100):
        state = json.loads(call(f"{base}/api/jobs/{job}"))
        if state["state"] in ("done", "failed"):
            return job, state
        time.sleep(0.1)
    raise AssertionError("never finished")


def test_a_recording_comes_back_as_four_parts_and_is_then_forgotten(base, tone_factory):
    song = tone_factory("a.wav").read_bytes()
    job, state = run(base, f"mix:{len(song)}", song)
    assert state["state"] == "done"
    for stem in separate.STEMS:
        assert call(f"{base}/api/jobs/{job}/{stem}.audio")[:4] == b"OggS"
    listen = np.frombuffer(call(f"{base}/api/jobs/{job}/bass.listen"), np.float32)
    assert abs(len(listen) - 2 * server.LISTEN_RATE) < 50
    folder = server.Path(server.tempfile.gettempdir())
    call(f"{base}/api/jobs/{job}", method="DELETE")
    assert refused(f"{base}/api/jobs/{job}/bass.audio") == 404
    assert folder.exists()


def test_parts_already_split_are_added_up_not_split_again(base, tone_factory):
    a, b = tone_factory("a.wav").read_bytes(), tone_factory("b.wav", seconds=3.0, freq=330).read_bytes()
    job, state = run(base, f"other:{len(a)},other:{len(b)}", a + b)
    assert state["state"] == "done"
    listen = np.frombuffer(call(f"{base}/api/jobs/{job}/other.listen"), np.float32)
    assert abs(len(listen) - 3 * server.LISTEN_RATE) < 50
    assert np.abs(np.frombuffer(call(f"{base}/api/jobs/{job}/bass.listen"), np.float32)).max() == 0


def test_a_file_that_is_not_audio_fails_and_the_queue_goes_on(base, tone_factory):
    _, state = run(base, "mix:400", b"nonsense" * 50)
    assert state["state"] == "failed" and "couldn't be read" in state["error"]
    song = tone_factory("a.wav").read_bytes()
    assert run(base, f"mix:{len(song)}", song)[1]["state"] == "done"


def test_what_it_refuses(base):
    assert refused(f"{base}/api/jobs?parts=mix:4", data=b"abcd", method="POST", headers={"Sec-Fetch-Site": "cross-site"}) == 403
    assert refused(f"{base}/api/jobs?parts=mix:9", data=b"abcd", method="POST") == 400
    assert refused(f"{base}/api/jobs?parts=../x:4", data=b"abcd", method="POST") == 400
    assert refused(f"{base}/%2e%2e/server.py") == 404
    assert b"MKA Maker" in call(f"{base}/")
