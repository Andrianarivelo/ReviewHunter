"""Port fallback and single instance per library (doi_hunter_web/ports.py).

What is checked here, without starting the real app (test_launcher.py does that):
  * the candidate list is the one the browser connector knows (settings.js, manifest bridge matches);
  * choose_port: the preferred port, then the port this library used last, then the other fallbacks;
  * the library lock is exclusive between processes and freed when its holder lets go;
  * locate() only adopts a recorded port when the server there says it serves THIS library, and
    classify() never treats another library's server as something to stop.
"""
import json
import os
import re
import socket
import subprocess
import sys
import threading
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"


def _base_with_free_candidates() -> int:
    """A port P such that P and P+2..P+9 are all free right now."""
    from doi_hunter_web import ports
    from doi_hunter_web.launcher import port_free

    for _ in range(200):
        with socket.socket() as s:
            s.bind((HOST, 0))
            base = s.getsockname()[1]
        if base + 9 < 65536 and all(port_free(HOST, p) for p in ports.candidate_ports(base)):
            return base
    raise RuntimeError("no free port range")


@contextmanager
def _listening(port: int):
    s = socket.socket()
    s.bind((HOST, port))
    s.listen()
    try:
        yield s
    finally:
        s.close()


@contextmanager
def _fake_instance(info: dict):
    """A tiny HTTP server answering /api/system/instance like ReviewHunter would."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps(info if self.path == "/api/system/instance" else {}).encode()
            self.send_response(200 if self.path == "/api/system/instance" else 404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    class Server(ThreadingHTTPServer):
        def server_bind(self):                      # no getfqdn() stall (see test_launcher)
            import socketserver

            socketserver.TCPServer.server_bind(self)
            self.server_name, self.server_port = "localhost", self.server_address[1]

    srv = Server((HOST, 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        yield srv.server_address[1]
    finally:
        srv.shutdown()
        srv.server_close()


def test_candidates_are_the_ones_the_connector_knows():
    from doi_hunter_web import ports

    assert ports.candidate_ports(8765) == [8765, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774]
    assert 8766 not in ports.candidate_ports(8765)            # Word add-in HTTPS
    assert all(p < 8775 for p in ports.candidate_ports(8765))  # 8775+ stays free for development copies
    js = (ROOT / "browser_extension" / "src" / "settings.js").read_text(encoding="utf-8")
    assert re.search(r"DEFAULT_PORT = (\d+);", js).group(1) == "8765"
    offsets = re.search(r"FALLBACK_OFFSETS = Object\.freeze\(\[([\d,\s]+)\]\)", js).group(1)
    assert tuple(int(x) for x in offsets.split(",")) == ports.FALLBACK_OFFSETS
    manifest = json.loads((ROOT / "browser_extension" / "manifest.json").read_text(encoding="utf-8"))
    matches = manifest["content_scripts"][0]["matches"]
    for host in ("127.0.0.1", "localhost"):
        for port in ports.candidate_ports(8765):
            assert f"http://{host}:{port}/*" in matches, f"app bridge missing on {host}:{port}"


def test_choose_port_order(library):
    from doi_hunter_web import ports

    base = _base_with_free_candidates()
    assert ports.choose_port(HOST, base) == base                       # preferred port when free
    with _listening(base):
        assert ports.choose_port(HOST, base) == base + 2               # first fallback
        (library / "server.json").write_text(json.dumps({"port": base + 5}), encoding="utf-8")
        assert ports.choose_port(HOST, base) == base + 5               # the port this library used last
        with _listening(base + 5):
            assert ports.choose_port(HOST, base) == base + 2
        (library / "server.json").write_text(json.dumps({"port": 1}), encoding="utf-8")
        assert ports.choose_port(HOST, base) == base + 2               # a record outside the list is ignored
        with ExitStack() as stack:
            for p in ports.candidate_ports(base)[1:]:
                stack.enter_context(_listening(p))
            assert ports.choose_port(HOST, base) is None                # all taken: report, never force
    assert ports.describe_candidates(base) == f"{base}, {base + 2}-{base + 9}"


def test_record_round_trip_and_garbage(library):
    from doi_hunter_web import ports

    assert ports.read_record() is None
    ports.write_record(8771, HOST)
    rec = ports.read_record()
    assert rec["port"] == 8771 and rec["url"] == "http://127.0.0.1:8771" and rec["pid"] == os.getpid()
    for junk in ("{", "[]", '{"port": "8771"}', '{"port": 70000}'):
        ports.record_path().write_text(junk, encoding="utf-8")
        assert ports.read_record() is None


def test_library_lock_is_exclusive_between_processes(library):
    from doi_hunter_web import ports

    probe = ("import sys; sys.path.insert(0, sys.argv[1]); from doi_hunter_web import ports; "
             "print(ports.lock_held_elsewhere(), ports.acquire_lock(timeout=0.3))")
    run = lambda: subprocess.run([sys.executable, "-c", probe, str(ROOT)], capture_output=True, text=True,  # noqa: E731
                                 timeout=60, env=dict(os.environ)).stdout.split()
    assert ports.acquire_lock()
    try:
        assert ports.lock_held_elsewhere() is False        # we hold it ourselves
        assert run() == ["True", "False"]                  # another process sees it held and cannot take it
    finally:
        ports.release_lock()
    assert run() == ["False", "True"]                      # released: the other process gets it


def test_locate_trusts_a_record_only_for_this_library(library):
    from doi_hunter_web import __version__, ports
    from doi_hunter_web.instance import code_stamp
    from doi_hunter_web.launcher import classify

    base = _base_with_free_candidates()
    ours = {"app": "ReviewHunter", "version": __version__, "code": code_stamp(), "root": str(ROOT),
            "pid": 1, "library": str(library.resolve())}
    other = {**ours, "library": str(library.parent / "someone-else")}
    assert classify(other) == "foreign"                     # another library's server is never stopped
    assert classify(ours) == "same"

    with _fake_instance(other) as port:
        (library / "server.json").write_text(json.dumps({"port": port}), encoding="utf-8")
        loc = ports.locate(HOST, base)
        assert (loc.port, loc.state) == (base, "none")      # not adopted: it serves another library
    with _fake_instance(ours) as port:
        (library / "server.json").write_text(json.dumps({"port": port}), encoding="utf-8")
        loc = ports.locate(HOST, base)
        assert (loc.port, loc.state) == (port, "same")      # found where the record said
    with _fake_instance(other) as port, _listening(base):
        loc = ports.locate(HOST, base)
        assert loc.state == "foreign"                        # the preferred port's holder is foreign


def test_prepare_stops_waiting_once_the_lock_is_released(library, monkeypatch):
    """Settings > Restart: the old server stops answering a moment before it lets the library lock go.
    The launcher waits for that, but no longer than needed (it used to wait the full settle time, 12 s,
    whenever it saw the lock still held: measured 14.3 s instead of 2.3 s in benchmark O, panel C)."""
    import time

    from doi_hunter_web import config, launcher

    base = _base_with_free_candidates()
    monkeypatch.setattr(config, "PREFERRED_PORT", base)
    monkeypatch.setenv("REVIEWHUNTER_LAUNCHER_SETTLE", "12")
    holder = subprocess.Popen(
        [sys.executable, "-c", "import sys, time; sys.path.insert(0, sys.argv[1]); from doi_hunter_web import ports; "
                               "ports.acquire_lock(); print('locked', flush=True); time.sleep(1.0)", str(ROOT)],
        stdout=subprocess.PIPE, text=True, env=dict(os.environ))
    try:
        assert holder.stdout.readline().strip() == "locked"
        t0 = time.perf_counter()
        plan = launcher.prepare(HOST)
        elapsed = time.perf_counter() - t0
    finally:
        holder.wait(timeout=30)
    assert plan == {"action": "start", "port": base, "replaced": False, "busy": None}
    assert 0.5 < elapsed < 6, f"waited {elapsed:.1f} s"       # waited for the lock, not for the settle time


def test_a_silent_program_costs_one_timeout_not_two():
    """A program that accepts connections and never answers (hung): the launcher asks it once. Asking
    /connector/ping after /api/system/instance timed out only doubled the wait (benchmark O, panel A)."""
    import time

    from doi_hunter_web.launcher import classify, probe

    base = _base_with_free_candidates()
    with _listening(base):
        t0 = time.perf_counter()
        found = probe(HOST, base, timeout=1.0)
        elapsed = time.perf_counter() - t0
    assert classify(found) == "foreign"
    assert elapsed < 1.8, f"{elapsed:.1f} s"


def test_connector_build_matches_its_manifest():
    """build.js BUILD is how a connector notices that the browser still runs its old background script.

    It only works when BUILD is the manifest version: a difference would make the connector reload
    itself for nothing (once), and an unchanged BUILD after a code change would hide an old background.
    """
    manifest = json.loads((ROOT / "browser_extension" / "manifest.json").read_text(encoding="utf-8"))
    js = (ROOT / "browser_extension" / "src" / "build.js").read_text(encoding="utf-8")
    assert re.search(r'export const BUILD = "([\d.]+)";', js).group(1) == manifest["version"]
    background = (ROOT / "browser_extension" / "src" / "background.js").read_text(encoding="utf-8")
    assert "build: BUILD" in background            # the status answer names the code that runs
