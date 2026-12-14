"""End-to-end: an unpacked connector updated on disk finishes its own update (real Chromium).

The reported bug (2026-11-02): after ReviewHunter updated browser_extension/ from 1.2.x to 1.4.0, the popup
(read from disk every time) was new, but Chrome kept running the OLD background script and manifest until
the extension was reloaded, so "Start ReviewHunter" failed with "unknown message startApp".

Scenario:
  1. load connector 1.2.2 (git OLD_REV) from a temporary folder, as a user who installed it long ago;
  2. overwrite that folder with the current connector (what an update of ReviewHunter does);
  3. open the popup once;
  4. the extension must now run the new version (manifest 1.4.x) and know "startApp".

Like the user's browser: the connector is loaded unpacked (DevTools Extensions.loadUnpacked) with Developer
mode ON (switched on in chrome://extensions; with it off, Chrome disables unpacked extensions on reload:
"unsupportedDeveloperExtension").

Second scenario (reported 2026-12-14, connector 1.5.1): the same update followed by a BROWSER RESTART.
Chrome then reads the new manifest (both versions agree: nothing to compare) but still runs the background
script it stored before the update. The user saw "It could not be started: Not found": the old background
only asked port 8765, held by another program, while ReviewHunter was running on 8767.

  1. load connector 1.4.2 (git STALE_REV); its address is a test port P held by "another program"
     (answers 404 "Not found"), with a stand-in ReviewHunter on P+2 (answers /connector/ping);
  2. quit the browser, replace the files with the current connector, start the browser again;
  3. the manifest is the new one but the background is the old one (the reported state);
  4. open the popup once: the connector reloads itself, then finds ReviewHunter on P+2;
  5. open the popup again: no second reload (it shows the page);
  6. quit, replace the files with a NEXT version (current + 1), start again and open nothing: the
     background notices by itself that it is old and reloads.

Harness detail: an extension loaded through DevTools is not loaded again at the next start (creation flag
0x8000). The flag is cleared in the profile between the two runs, which gives exactly the entry of a
connector loaded with "Load unpacked" (flags 38, location 4).

Usage:  .venv/Scripts/python.exe tools/extension_update_e2e.py [--browser <chrome.exe>] [--headed]
                                                              [--only update|restart]
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

OLD_REV = "a0dcc21"   # connector 1.2.2, before the background knew "startApp"
STALE_REV = "c7eb8ed"  # connector 1.4.2, whose background only asks the configured port
RUNTIME = ("manifest.json", "icons", "src")   # what an update of ReviewHunter replaces
# Asked from an extension page: what the background answers to "status" (build: absent before 1.5.1).
STATUS_JS = ("chrome.runtime.sendMessage({type: 'status', force: true}).then(r => JSON.stringify("
             "{online: r.online, error: r.error || '', url: r.serverUrl, build: r.build || ''}), e => JSON.stringify({error: e.message}))")

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from extension_e2e import find_browser  # noqa: E402
from extension_launch_e2e import page, targets  # noqa: E402
from ui_snapshot import CDP, free_port  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def old_connector(dest: Path, rev: str = OLD_REV) -> Path:
    data = subprocess.run(["git", "archive", "--format=tar", rev, "browser_extension"], cwd=ROOT,
                          capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        t.extractall(dest, filter="data")
    return dest / "browser_extension"


async def run(args) -> int:
    work = Path(tempfile.mkdtemp(prefix="rh-update-e2e-"))
    ext_dir = old_connector(work)
    checks = []

    def check(name, ok, detail=""):
        checks.append(ok)
        print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")

    devtools = free_port()
    profile = tempfile.mkdtemp(prefix="rh-update-profile-")
    browser = subprocess.Popen([args.browser or find_browser(""), f"--remote-debugging-port={devtools}",
                                f"--user-data-dir={profile}", "--enable-unsafe-extension-debugging",
                                "--no-first-run", "--no-default-browser-check",
                                *([] if args.headed else ["--headless=new"]), "about:blank"])
    try:
        for _ in range(60):
            try:
                await targets(devtools)
                break
            except OSError:
                time.sleep(0.3)
        # Developer mode on, as in the user's browser (required for unpacked extensions to reload).
        ui, _ = await page(devtools, "chrome://extensions/")
        await asyncio.sleep(1.5)
        await ui.eval("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}).then(() => 1)")
        version_info = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{devtools}/json/version").read())
        import websockets

        bws = await websockets.connect(version_info["webSocketDebuggerUrl"], max_size=2 ** 24)
        bcdp = CDP(bws)
        asyncio.create_task(bcdp.listen())
        ext_id = (await bcdp.send("Extensions.loadUnpacked", path=str(ext_dir)))["id"]
        base = f"chrome-extension://{ext_id}"
        await asyncio.sleep(2)
        info = await ui.eval("chrome.developerPrivate.getProfileConfiguration().then(c => c.inDeveloperMode)"
                             " .then(dev => chrome.developerPrivate.getExtensionsInfo({includeDisabled: true})"
                             f".then(l => JSON.stringify({{dev, ext: (l.find(e => e.id === '{ext_id}') || {{}}).state}})))")
        print(f"       browser state after install: {info}")
        opts, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1)
        before = await opts.eval("chrome.runtime.getManifest().version")
        check("old connector loaded", before.startswith("1.2"), before)
        old = await opts.eval("chrome.runtime.sendMessage({type: 'startApp'})"
                              ".then(r => JSON.stringify(r), e => e.message)")
        check("old background does not know startApp (the reported error)", "unknown message" in str(old), str(old))

        # The update: ReviewHunter replaces the folder's files (installer / git pull).
        for name in ("manifest.json", "icons", "src"):
            target = ext_dir / name
            if target.is_dir():
                shutil.rmtree(target)
            src = ROOT / "browser_extension" / name
            shutil.copytree(src, target) if src.is_dir() else shutil.copy2(src, target)
        disk = json.loads((ext_dir / "manifest.json").read_text(encoding="utf-8"))["version"]

        t0 = time.time()
        await page(devtools, f"{base}/src/popup/popup.html")       # the user clicks the toolbar button
        # Watch from chrome://extensions (that page survives the extension's reload).
        version, state = "", ""
        for _ in range(60):
            await asyncio.sleep(0.5)
            got = await ui.eval("chrome.developerPrivate.getExtensionsInfo({includeDisabled: true}).then(l => "
                                f"JSON.stringify(l.find(e => e.id === '{ext_id}') || {{}}))")
            got = json.loads(got)
            version, state = got.get("version", ""), got.get("state", "")
            if version == disk and state == "ENABLED":
                break
        check("opening the popup finishes the update", version == disk, f"{before} -> {version} in {time.time() - t0:.1f} s")
        await asyncio.sleep(1.5)
        fresh, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1.5)
        # The new background really tries to start ReviewHunter (no helper registered for this copy): an old one
        # answers "unknown message" at once, so 3 s without that answer means the message is handled.
        known = await fresh.eval("Promise.race([chrome.runtime.sendMessage({type: 'startApp'})"
                                 ".then(r => JSON.stringify(r), e => e.message),"
                                 " new Promise(r => setTimeout(() => r('handled (starting)'), 3000))])"
                                 ".then(v => v + ' | permissions: ' + chrome.runtime.getManifest().permissions"
                                 ".includes('nativeMessaging'))")
        check("the new background knows startApp", "unknown message" not in str(known) and bool(known), str(known)[:120])
        check("the connector stays enabled", state == "ENABLED", str(state))
    finally:
        browser.kill()
        shutil.rmtree(profile, ignore_errors=True)
    print(f"\n{sum(checks)}/{len(checks)} checks passed")
    return 0 if all(checks) else 1


# ======================================================================================
# Second scenario: update, then browser restart (old background behind a new manifest)
# ======================================================================================

def replace_files(ext_dir: Path, version: str = "", source: Path = ROOT / "browser_extension") -> str:
    """Replace the connector's files with those of ``source`` (an update; default: the current connector).

    ``version``: pretend a next version (manifest and build.js). Returns the version now on disk.
    """
    for name in RUNTIME:
        target = ext_dir / name
        if target.is_dir():
            shutil.rmtree(target)
        src = Path(source) / name
        shutil.copytree(src, target) if src.is_dir() else shutil.copy2(src, target)
    manifest = ext_dir / "manifest.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if version:
        data["version"] = version
        manifest.write_text(json.dumps(data, indent=2), encoding="utf-8")
        build = ext_dir / "src" / "build.js"
        build.write_text(re.sub(r'export const BUILD = "[\d.]+";', f'export const BUILD = "{version}";',
                                build.read_text(encoding="utf-8")), encoding="utf-8")
    return data["version"]


def stand_ins():
    """Another program on port P (404 "Not found", like the user's) and a stand-in ReviewHunter on P+2."""
    def handler(is_reviewhunter: bool):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                ok = is_reviewhunter and self.path.startswith("/connector/ping")
                body = json.dumps({"app": "ReviewHunter", "version": "0", "library": {"items": 1}} if ok
                                  else {"error": "Not found", "details": None}).encode()
                self.send_response(200 if ok else 404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        return Handler

    for port in range(18765, 19765, 20):      # far from the real ports (8765-8774): the user's apps are untouched
        try:
            servers = [ThreadingHTTPServer(("127.0.0.1", port), handler(False)),
                       ThreadingHTTPServer(("127.0.0.1", port + 2), handler(True))]
        except OSError:
            continue
        for srv in servers:
            threading.Thread(target=srv.serve_forever, daemon=True).start()
        return port, servers
    raise RuntimeError("no free pair of test ports")


async def start_browser(args, profile: str):
    """Start the browser on ``profile``; returns (process, browser-level CDP client, DevTools port)."""
    import websockets

    devtools = free_port()                         # a new port each time: the previous browser may linger
    proc = subprocess.Popen([args.browser or find_browser(""), f"--remote-debugging-port={devtools}",
                             f"--user-data-dir={profile}", "--enable-unsafe-extension-debugging",
                             "--no-first-run", "--no-default-browser-check",
                             *([] if args.headed else ["--headless=new"]), "about:blank"])
    info = None
    for _ in range(60):
        try:
            info = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{devtools}/json/version", timeout=3).read())
            break
        except OSError:
            await asyncio.sleep(0.3)
    if info is None:
        proc.kill()
        raise RuntimeError("the test browser did not start")
    cdp = CDP(await websockets.connect(info["webSocketDebuggerUrl"], max_size=2 ** 24))
    asyncio.create_task(cdp.listen())
    return proc, cdp, devtools


async def quit_browser(proc, cdp, profile: str, ext_id: str) -> None:
    """Quit politely (the profile must be written), then make the extension load again at the next start."""
    try:
        await asyncio.wait_for(cdp.send("Browser.close"), 10)
    except Exception:
        pass
    for _ in range(100):                           # up to 20 s, without blocking the event loop
        if proc.poll() is not None:
            break
        await asyncio.sleep(0.2)
    else:
        proc.kill()
    await asyncio.sleep(1)
    prefs = Path(profile) / "Default" / "Secure Preferences"
    data = json.loads(prefs.read_text(encoding="utf-8"))
    entry = data["extensions"]["settings"][ext_id]
    entry["creation_flags"] = int(entry.get("creation_flags", 0)) & ~0x8000    # see "Harness detail" above
    prefs.write_text(json.dumps(data), encoding="utf-8")


async def ask_status(devtools: int, base: str) -> dict:
    """Open an extension page and ask the background for its status ({} when the page died in a reload)."""
    async def ask() -> dict:
        tab, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1.2)
        return json.loads(await tab.eval(STATUS_JS))

    try:
        return await asyncio.wait_for(ask(), 15)      # a page caught by a reload never answers
    except Exception:
        return {}


async def run_restart(args) -> int:
    work = Path(tempfile.mkdtemp(prefix="rh-update-e2e-"))
    ext_dir = old_connector(work, STALE_REV)
    current = json.loads((ROOT / "browser_extension" / "manifest.json").read_text(encoding="utf-8"))["version"]
    checks = []

    def check(name, ok, detail=""):
        checks.append(ok)
        print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")

    port, servers = stand_ins()
    elsewhere = f"http://127.0.0.1:{port + 2}"
    profile = tempfile.mkdtemp(prefix="rh-update-profile-")
    proc, cdp, devtools = await start_browser(args, profile)
    try:
        ui, _ = await page(devtools, "chrome://extensions/")
        await asyncio.sleep(1.5)
        await ui.eval("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}).then(() => 1)")
        ext_id = (await cdp.send("Extensions.loadUnpacked", path=str(ext_dir)))["id"]
        base = f"chrome-extension://{ext_id}"
        await asyncio.sleep(2)
        opts, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1)
        await opts.eval(f"chrome.storage.local.set({{serverUrl: 'http://127.0.0.1:{port}'}}).then(() => 1)")
        loaded = await opts.eval("chrome.runtime.getManifest().version")
        check("connector 1.4.2 loaded", loaded == "1.4.2", loaded)
        await asyncio.sleep(2)

        # ---- the update, then a browser restart ----
        await quit_browser(proc, cdp, profile, ext_id)
        replace_files(ext_dir)
        proc, cdp, devtools = await start_browser(args, profile)
        await asyncio.sleep(3)
        opts, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1.5)
        manifest = await opts.eval("chrome.runtime.getManifest().version")
        before = json.loads(await opts.eval(STATUS_JS))
        check("after the restart the manifest is the new one", manifest == current, manifest)
        check("but the old background still answers (the reported state)",
              not before.get("build") and not before.get("online") and before.get("error") == "Not found", str(before))

        t0 = time.time()
        await page(devtools, f"{base}/src/popup/popup.html")       # the user clicks the toolbar button
        after = {}
        for _ in range(30):
            await asyncio.sleep(1)
            after = await ask_status(devtools, base)
            if after.get("build") == current:
                break
        check("opening the popup reloads the connector", after.get("build") == current,
              f"build {after.get('build') or 'none'} in {time.time() - t0:.1f} s")
        check("the new background finds ReviewHunter on its other port",
              after.get("online") is True and after.get("url") == elsewhere, str(after))

        popup, _ = await page(devtools, f"{base}/src/popup/popup.html")
        await asyncio.sleep(4)
        try:
            shown = await popup.eval("[...document.querySelectorAll('main > .state')].filter(s => !s.hidden)"
                                     ".map(s => s.id).join(',') + ' | ' + document.getElementById('offline-reason').textContent")
        except Exception as e:
            shown = f"popup closed: {e}"
        check("the popup opens normally afterwards (no second reload)",
              "restarts now" not in shown and "closed" not in shown and "state-offline" not in shown, shown[:110])

        # ---- a later update, nothing opened: the background finishes it alone ----
        nxt = ".".join(current.split(".")[:-1] + [str(int(current.split(".")[-1]) + 1)])
        await asyncio.sleep(2)
        await quit_browser(proc, cdp, profile, ext_id)
        replace_files(ext_dir, version=nxt)
        t0 = time.time()
        proc, cdp, devtools = await start_browser(args, profile)
        print(f"       restarted with {nxt} on disk", flush=True)
        seen, alone = [], {}
        for _ in range(30):
            await asyncio.sleep(1)
            alone = await ask_status(devtools, base)
            if alone.get("build") and alone["build"] not in seen:
                seen.append(alone["build"])
            if alone.get("build") == nxt:
                break
        # The record of the reload proves the old background did it (the browser alone keeps the old script).
        opts, _ = await page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1.2)
        record = await opts.eval("chrome.storage.local.get('updateReload').then(r => (r.updateReload || {}).target || '')")
        check("a later update: the background reloads by itself", alone.get("build") == nxt and record == nxt,
              f"{current} -> {nxt} in {time.time() - t0:.1f} s, reload recorded for {record or 'nothing'}")
        ui, _ = await page(devtools, "chrome://extensions/")
        await asyncio.sleep(1.5)
        state = await ui.eval("chrome.developerPrivate.getExtensionsInfo({includeDisabled: true}).then(l => "
                              f"JSON.stringify(l.filter(e => e.id === '{ext_id}').map(e => [e.version, e.state])))")
        check("the connector stays enabled", state == json.dumps([[nxt, "ENABLED"]], separators=(",", ":")), state)
        gone = []
        for p in (port, port + 2):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{p}/connector/ping", timeout=3)
            except urllib.error.HTTPError:
                pass                                  # the "other program" answers 404: still there
            except OSError:
                gone.append(p)
        check("the other program was never touched", not gone, f"ports {port} and {port + 2} still answer")
    finally:
        proc.kill()
        for srv in servers:
            srv.shutdown()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(work, ignore_errors=True)
    print(f"\n{sum(checks)}/{len(checks)} checks passed")
    return 0 if all(checks) else 1


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--browser", default="")
    p.add_argument("--headed", action="store_true")
    p.add_argument("--only", choices=("update", "restart"), default="", help="run one scenario (default: both)")
    args = p.parse_args()
    codes = []
    if args.only != "restart":
        print("== Update without a restart (old manifest and old background) ==")
        codes.append(asyncio.run(run(args)))
    if args.only != "update":
        print("\n== Update, then browser restart (new manifest, old background) ==")
        codes.append(asyncio.run(run_restart(args)))
    return max(codes)


if __name__ == "__main__":
    sys.exit(main())
