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

Usage:  .venv/Scripts/python.exe tools/extension_update_e2e.py [--browser <chrome.exe>] [--headed]
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

OLD_REV = "a0dcc21"   # connector 1.2.2, before the background knew "startApp"

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from extension_e2e import find_browser  # noqa: E402
from extension_launch_e2e import page, targets  # noqa: E402
from ui_snapshot import CDP, free_port  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def old_connector(dest: Path) -> Path:
    data = subprocess.run(["git", "archive", "--format=tar", OLD_REV, "browser_extension"], cwd=ROOT,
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


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--browser", default="")
    p.add_argument("--headed", action="store_true")
    return asyncio.run(run(p.parse_args()))


if __name__ == "__main__":
    sys.exit(main())
