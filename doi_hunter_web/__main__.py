"""Launch ReviewHunter as a local web app.

Usage:
    python -m doi_hunter_web                  # port 8765, or the next free one (8767-8774) if another program uses it
    python -m doi_hunter_web --port 8080      # exactly this port (no fallback)
    python -m doi_hunter_web --no-browser     # don't auto-open the browser

Env overrides:
    REVIEWHUNTER_HOME    library directory (default: ~/ReviewHunter)
    REVIEWHUNTER_HOST    bind address       (default: 127.0.0.1)
    REVIEWHUNTER_PORT    preferred port     (default: 8765; fallbacks are this port + 2 ... + 9)
    REVIEWHUNTER_MAILTO  email for the CrossRef polite pool (optional, faster)

One server per library (ports.py): the server holds <library>/server.lock while it runs and records its
port in <library>/server.json, which the launcher, the shortcuts and the browser connector read.
"""
from __future__ import annotations

import argparse
import logging
import os
import socket
import threading
import time
import webbrowser
from typing import Optional

from . import config

GRACEFUL_SHUTDOWN_S = 5          # Quit / Restart: running requests get this long, then they are cancelled

def _port_free(host: str, port: int) -> bool:
    """Same rule as the launcher (SO_REUSEADDR on POSIX, so TIME_WAIT after a quit is not "busy")."""
    from .launcher import port_free

    return port_free(host, port)


def _reserve(host: str, port: int) -> Optional[socket.socket]:
    """Bind the port now (same options as port_free and uvicorn), or None if it was just taken."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if os.name != "nt":
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind((host, port))
        return s
    except OSError:
        s.close()
        return None


def _open_when_ready(url: str, host: str, port: int) -> None:
    deadline = time.time() + 15
    while time.time() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.4)
            try:
                s.connect((host, port))
                webbrowser.open(url)
                return
            except OSError:
                time.sleep(0.2)


def _claim(host: str, preferred: int, explicit: bool, no_browser: bool) -> Optional[int]:
    """Become this library's server: take its lock, then pick the port. None = already served (opened).

    Must run BEFORE doi_hunter_web.server is imported: server.py trusts the Origin of ``config.PORT``,
    which the caller sets to the port returned here.
    """
    from . import ports
    from .launcher import START_TIMEOUT_S, classify, probe, stop_instance

    def already(port: int) -> None:
        url = f"http://{host}:{port}"
        print(f"\n  ReviewHunter is already running at {url} - opening it.")
        if not no_browser:
            webbrowser.open(url)

    # 1. One server per library. Another one holds the lock: reuse it, replace it if it is older code, or
    #    wait while it finishes starting.
    if not ports.acquire_lock(timeout=1.0):
        deadline = time.time() + START_TIMEOUT_S
        stopped = False
        while True:
            loc = ports.locate(host, preferred)
            if loc.state == "same":
                already(loc.port)
                return None
            if loc.state == "stale" and not stopped:
                stopped = True
                print(f"\n  Replacing the running ReviewHunter {loc.found.get('version')} "
                      f"from {loc.found.get('root') or 'another folder'}...")
                if not stop_instance(host, loc.port, loc.found):
                    raise SystemExit(f"An older ReviewHunter keeps port {loc.port} busy and could not be stopped.")
            if ports.acquire_lock(timeout=0.5):
                break
            if time.time() > deadline:
                raise SystemExit(f"Another ReviewHunter process is using this library ({ports.lock_path()}) "
                                 "and does not answer. End it, or restart the computer.")

    # 2. The port: the preferred one when free; an older ReviewHunter holding it is replaced; another
    #    program holding it is left alone and the next free fallback port is used instead.
    if _port_free(host, preferred):
        return preferred
    found = probe(host, preferred)
    state = classify(found)
    if state == "same":        # a server of this code and library without the lock (cannot normally happen)
        ports.release_lock()
        already(preferred)
        return None
    if state == "stale":
        print(f"\n  Replacing the running ReviewHunter {found.get('version')} "
              f"from {found.get('root') or 'another folder'}...")
        if not stop_instance(host, preferred, found):
            raise SystemExit(f"An older ReviewHunter keeps port {preferred} busy and could not be stopped.")
        return preferred
    if explicit:
        raise SystemExit(f"Port {preferred} is used by another program. Close it, or start without --port: "
                         f"ReviewHunter then uses the next free port ({ports.describe_candidates(preferred)}).")
    port = ports.choose_port(host, preferred)
    if port is None:
        raise SystemExit(f"The ports ReviewHunter can use ({ports.describe_candidates(preferred)}) are all used by "
                         "other programs. Close one of them, or set REVIEWHUNTER_PORT to another port.")
    print(f"\n  Port {preferred} is used by another program (left untouched): using port {port} instead.")
    return port


def main() -> None:
    parser = argparse.ArgumentParser(prog="review-hunter-web", description="ReviewHunter local library app")
    parser.add_argument("--host", default=config.HOST)
    parser.add_argument("--port", type=int, default=None,
                        help=f"exact port (default: {config.PREFERRED_PORT}, or the next free one when another "
                             "program uses it)")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--no-https", action="store_true", help="do not start the Word add-in HTTPS listener")
    parser.add_argument("--reload", action="store_true", help="dev: auto-reload on code change")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
    )

    try:
        import uvicorn
    except ImportError:
        raise SystemExit(
            "Missing dependencies. Install with:\n"
            "    pip install fastapi uvicorn[standard]"
        )

    # Single instance per library, but never a stale one: an instance of another install folder or an
    # older version is replaced, so whatever starts the app always gets this code (see launcher.py).
    # The port is bound the moment it is chosen and handed to uvicorn (serve(sockets=...)): between a
    # "free?" check and a bind seconds later (imports), another program could take it.
    explicit = args.port is not None
    sock = None
    for _attempt in range(3):
        port = _claim(args.host, args.port if explicit else config.PREFERRED_PORT, explicit, args.no_browser)
        if port is None:
            return
        sock = _reserve(args.host, port)
        if sock is not None:
            break
    if sock is None:
        raise SystemExit(f"Port {port} was taken by another program while ReviewHunter was starting. Try again.")
    from . import ports

    # A restore staged from the Backups panel is applied before any DB connection opens, and only once this
    # process owns the library (lock above): never under a running server's feet.
    from .gdrive import apply_pending_restore

    restored = apply_pending_restore()
    if restored:
        print(f"  Restored library database from backup -> {restored}")

    config.PORT = port                     # before server.py is imported: its Origin guard trusts this port
    ports.write_record(port, args.host)
    url = f"http://{args.host}:{port}"

    print(f"\n  ReviewHunter - {url}")
    print(f"      library: {config.library_root()}")

    if not args.no_browser:
        threading.Thread(target=_open_when_ready, args=(url, args.host, port), daemon=True).start()

    # Quit / Restart must end the process: graceful shutdown waits at most this long for running requests
    # (a long download, an open live-events socket) before cancelling them. The library lock (ports.py) is
    # only released when this process ends, so a process that lingers would block the restart.
    graceful = {"timeout_graceful_shutdown": GRACEFUL_SHUTDOWN_S}
    servers = [uvicorn.Server(uvicorn.Config("doi_hunter_web.server:app", host=args.host, port=port,
                                             reload=False, log_level="info" if args.verbose else "warning",
                                             **graceful))]

    # HTTPS listener for the Word add-in (Office requires TLS even on localhost).
    https_port = int(config.get_settings().get("https_port") or 8766)
    no_https = args.no_https or os.environ.get("REVIEWHUNTER_NO_HTTPS") == "1"   # tests, CI, headless servers
    if not no_https and _port_free("127.0.0.1", https_port):
        try:
            from .addin import ensure_certificates, write_manifest

            certs = ensure_certificates()
            write_manifest()
            servers.append(uvicorn.Server(uvicorn.Config(
                "doi_hunter_web.server:app", host="127.0.0.1", port=https_port, log_level="warning",
                ssl_certfile=str(certs["cert"]), ssl_keyfile=str(certs["key"]), **graceful)))
            print(f"      Word add-in: https://localhost:{https_port}/addin/taskpane.html")
        except Exception as e:  # never block the main app because of the add-in listener
            print(f"      Word add-in listener disabled: {e}")
    print()

    if args.reload:
        sock.close()                                  # the reloader binds by itself
        os.environ["REVIEWHUNTER_PORT"] = str(port)   # its worker process re-reads the port from here
        uvicorn.run("doi_hunter_web.server:app", host=args.host, port=port, reload=True)
        return

    import asyncio

    from . import instance

    instance.register(servers)   # lets Settings > Quit / Restart and newer launchers stop this process

    async def serve_all() -> None:
        main_server, *others = servers
        await asyncio.gather(main_server.serve(sockets=[sock]), *(srv.serve() for srv in others))

    try:
        asyncio.run(serve_all())
    finally:
        ports.release_lock()     # the operating system would release it at exit anyway; this is just tidy


if __name__ == "__main__":
    main()
