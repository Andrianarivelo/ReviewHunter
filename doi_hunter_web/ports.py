"""Which port ReviewHunter listens on, and how every starter finds the running server.

ReviewHunter prefers port 8765 (``REVIEWHUNTER_PORT`` changes it). When another program already uses
that port, it no longer refuses to start: it takes the first free port of a short, fixed list.

    preferred P (8765), then P+2 ... P+9 (8767 ... 8774)
    P+1 (8766) is the Word add-in's HTTPS listener; 8775 and above are left to development copies.

The browser connector knows the same list (``browser_extension/src/settings.js``, a test keeps the two
in step), so it can find ReviewHunter wherever it had to go.

Once the port can change, the port itself no longer guarantees "one ReviewHunter per library". Three
pieces do instead, all in the library folder:

* ``server.lock``: an exclusive operating-system lock that the server process holds for its whole
  life. The operating system releases it when the process ends, even after a crash.
* ``server.json``: the port the last server of this library used. It is only a hint (a crash leaves
  it behind), always confirmed by asking that port who it is (``/api/system/instance`` reports the
  library it serves).
* ``locate()``: where this library's server is, or what holds the preferred port.

Everything that starts ReviewHunter goes through this module: ``__main__`` (the server process),
``launcher`` (shortcuts) and ``native_host`` (the browser connector's start button).
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from . import config

IS_WINDOWS = os.name == "nt"
FALLBACK_OFFSETS = tuple(range(2, 10))   # P+2 .. P+9: 8 fallback ports
RECORD_NAME = "server.json"
LOCK_NAME = "server.lock"


# ======================================================================================
# Candidate ports
# ======================================================================================

def candidate_ports(preferred: Optional[int] = None) -> list[int]:
    """The preferred port first, then the fallback ports, in the order they are tried."""
    p = int(preferred or config.PREFERRED_PORT)
    return [p] + [p + d for d in FALLBACK_OFFSETS if p + d <= 65535]


def https_port() -> int:
    """The Word add-in's HTTPS port: never handed out as a fallback for the main app."""
    try:
        return int(config.get_settings().get("https_port") or 8766)
    except (TypeError, ValueError, OSError):
        return 8766


def choose_port(host: str, preferred: Optional[int] = None) -> Optional[int]:
    """First port the server can bind now, or None when every candidate is taken.

    Order: the preferred port, then the port this library used last time (so the address the browser
    connector remembered stays valid across restarts), then the remaining fallback ports.
    """
    from .launcher import port_free

    ports = candidate_ports(preferred)
    record = read_record()
    last = [record["port"]] if record and record["port"] in ports[1:] else []
    blocked = {https_port()}
    seen: set[int] = set()
    for port in [ports[0], *last, *ports[1:]]:
        if port in seen or (port in blocked and port != ports[0]):
            continue
        seen.add(port)
        if port_free(host, port):
            return port
    return None


def describe_candidates(preferred: Optional[int] = None) -> str:
    """'8765, 8767-8774' for messages."""
    ports = candidate_ports(preferred)
    rest = ports[1:]
    return f"{ports[0]}, {rest[0]}-{rest[-1]}" if rest else str(ports[0])


# ======================================================================================
# Record of the last port (a hint, never trusted without asking the server)
# ======================================================================================

def record_path() -> Path:
    return config.library_root() / RECORD_NAME


def read_record() -> Optional[dict]:
    """The last server's port for this library, or None (missing, unreadable or malformed)."""
    try:
        data = json.loads(record_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("port"), int) or not 0 < data["port"] < 65536:
        return None
    return data


def write_record(port: int, host: str) -> None:
    """Called by the server process once it owns the library lock and knows its port."""
    from . import __version__

    data = {"port": port, "host": host, "url": f"http://{host}:{port}", "pid": os.getpid(),
            "version": __version__, "preferred_port": config.PREFERRED_PORT,
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    path = record_path()
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        os.replace(tmp, path)          # atomic: a reader never sees half a file
    except OSError:
        pass                           # the record only speeds up finding the server; never fatal


# ======================================================================================
# One server per library: an exclusive lock held for the life of the server process
# ======================================================================================

_lock_file = None                      # open handle while this process holds the library lock


def lock_path() -> Path:
    return config.library_root() / LOCK_NAME


def _try_lock(fh) -> bool:
    """Non-blocking exclusive lock on the first byte (Windows) or the whole file (POSIX)."""
    try:
        if IS_WINDOWS:
            import msvcrt

            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def _unlock(fh) -> None:
    try:
        if IS_WINDOWS:
            import msvcrt

            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass


def acquire_lock(timeout: float = 0.0) -> bool:
    """Take this library's server lock (waiting up to ``timeout`` seconds). Kept until release_lock()
    or the end of the process. Python file handles are not inherited, so child processes never hold it."""
    global _lock_file
    if _lock_file is not None:
        return True
    path = lock_path()
    try:
        fh = open(path, "a+b")
    except OSError:
        return True                    # unwritable library folder: behave as before (port = single instance)
    deadline = time.time() + max(0.0, timeout)
    while not _try_lock(fh):
        if time.time() >= deadline:
            fh.close()
            return False
        time.sleep(0.2)
    _lock_file = fh
    return True


def release_lock() -> None:
    global _lock_file
    if _lock_file is not None:
        _unlock(_lock_file)
        _lock_file.close()
        _lock_file = None


def lock_held_elsewhere() -> bool:
    """Does another process hold this library's lock (a server running, or starting)?"""
    if _lock_file is not None:
        return False
    try:
        fh = open(lock_path(), "a+b")
    except OSError:
        return False
    try:
        if _try_lock(fh):
            _unlock(fh)
            return False
        return True
    finally:
        fh.close()


# ======================================================================================
# Finding this library's server
# ======================================================================================

def same_library(found: Optional[dict]) -> Optional[bool]:
    """True / False when the server reports which library it serves; None for versions before 2.13."""
    lib = (found or {}).get("library")
    if not lib:
        return None
    ours = str(config.library_root())
    return os.path.normcase(os.path.abspath(lib)) == os.path.normcase(os.path.abspath(ours))


@dataclass
class Located:
    """Where to look: ``port`` with what answers there (``found``) and ``state``:

    none     nothing listens on the preferred port, and no server of this library was found
    same     this library's server, running this install's current code
    stale    a ReviewHunter to replace (older code, other install folder, or a version before 2.13)
    foreign  another program, or a ReviewHunter serving another library: never stopped
    """
    port: int
    found: Optional[dict]
    state: str

    @property
    def url(self) -> str:
        return f"http://{config.HOST}:{self.port}"


def locate(host: str, preferred: Optional[int] = None) -> Located:
    """The recorded port first (confirmed by the server itself), then the preferred port.

    Ports are bind-tested before any HTTP request: on Windows a connection to a closed port takes
    about a second to fail, a bind test answers at once.
    """
    from .launcher import classify, port_free, probe

    preferred = int(preferred or config.PREFERRED_PORT)
    record = read_record()
    if record and record["port"] != preferred and not port_free(host, record["port"]):
        found = probe(host, record["port"])
        if found and found.get("app") == "ReviewHunter" and same_library(found):
            return Located(record["port"], found, classify(found))
    if port_free(host, preferred):
        return Located(preferred, None, "none")
    found = probe(host, preferred)
    return Located(preferred, found, classify(found))
