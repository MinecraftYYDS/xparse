"""Run against a local or public XParse instance using known public fixtures."""
import json
import sys
import time
import urllib.request
from urllib.parse import urlparse

root = sys.argv[1].rstrip("/")


def api(path, body=None):
    req = urllib.request.Request(root + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)


fixtures = [
    ("jack/status/20", []),
    ("NASA/status/2105698284354367897", ["jpg"] * 4),
    ("NASA/status/2107095768821576019", ["mp4"]),
    ("GIPHY/status/2090559778699489429", ["gif"]),
]
assert api("/healthz")["ok"]
for post, expected in fixtures:
    state = api("/api/parse", {"url": "https://x.com/" + post})
    until = time.monotonic() + 120
    while state["stage"] not in ("done", "error") and time.monotonic() < until:
        time.sleep(1)
        state = api("/api/job/" + state["id"])
    assert state["stage"] == "done", state
    result = state["result"]
    assert result["text"], post
    assert [m["format"] for m in result["media"]] == expected, result["media"]
    for media in result["media"]:
        link = api("/api/link/" + media["download"], {})
        assert link["expires"] - time.time() * 1000 > 86_399_000
        # Test this instance even if configured to generate a public origin.
        path = urlparse(link["url"]).path
        req = urllib.request.Request(root + path, headers={"Range": "bytes=0-15"})
        with urllib.request.urlopen(req, timeout=20) as res:
            assert res.status == 206
            data = res.read()
            if media["format"] == "gif":
                assert res.headers["Content-Type"] == "image/gif"
                assert data[:6] in (b"GIF87a", b"GIF89a")
    print("OK", post, expected, flush=True)
