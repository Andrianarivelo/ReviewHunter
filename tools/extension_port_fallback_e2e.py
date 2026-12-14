"""End-to-end, in a REAL Chromium: ReviewHunter when another program holds its port (2.13 / connector 1.5).

The situation reported by the user: another program listens on 8765, the connector popup said
"It could not be started: port 8765 is used by another program". What this proves, with the real
extension, the real native-messaging helper and a real server (throw-away library):

  1. startApp: the helper starts ReviewHunter on a fallback port (8767-8774) and the connector adopts
     that address (its configured address stays 8765);
  2. the program on 8765 is never touched (still listening at the end);
  3. openApp opens the app on the fallback port; the app bridge (content script) is injected there and
     the service worker accepts the page as the ReviewHunter app (hand-off origin check);
  4. the popup, opened while ReviewHunter is stopped, starts it again and shows the library;
  5. "Save to" > new collection in the popup: the "Create <name>" row, the New collection form with a
     parent, reuse of an existing sibling, and Enter in the form never saves the page.
Screenshots of the popup (light and dark) go to --shots.

If 8765 is free when the test starts, the test holds it itself with a socket that never answers.
The user's real library is never used (REVIEWHUNTER_HOME is a temporary folder). The connector looks for
ReviewHunter on every candidate port, so a ReviewHunter that is already running would be found instead of
the test one: the test then refuses to start (exit code 2), and it stops at once if the server it reaches
is not the test library. (2026-12-14: run while the real app was on 8767, it added a test item and two
test collections to the real library and quit the real app. They were removed by hand; hence this guard.)

Usage:  .venv/Scripts/python.exe tools/extension_port_fallback_e2e.py [--browser <chromium.exe>] [--headed]
                                                                    [--shots <folder>]
Exit code 0 when every check passes.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from extension_e2e import find_browser  # noqa: E402
from extension_launch_e2e import attach, http, page, targets, up  # noqa: E402
from ui_snapshot import free_port  # noqa: E402

from doi_hunter_web import native_host, ports  # noqa: E402
from doi_hunter_web.launcher import port_free  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / "browser_extension"
ID = native_host.extension_path_id(EXT)
PREFERRED = 8765
FALLBACKS = ports.candidate_ports(PREFERRED)[1:]


def listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=3):
            return True
    except OSError:
        return False


async def wait_state(cdp, done=("state-loading", "state-starting", ""), tries=160) -> str:
    """Id of the visible popup state once it is no longer loading / starting."""
    state = ""
    for _ in range(tries):
        state = await cdp.eval("[...document.querySelectorAll('main > .state')].find(s => !s.hidden)?.id || ''")
        if state not in done:
            return state
        await asyncio.sleep(0.5)
    return state


async def run(args) -> int:
    home = Path(tempfile.mkdtemp(prefix="rh-port-e2e-"))
    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    checks: list[tuple[str, bool, str]] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        checks.append((name, ok, detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")

    # Never next to a running ReviewHunter: the connector would find it and the test would write to it.
    running = [p for p in [PREFERRED, *FALLBACKS] if up(f"http://127.0.0.1:{p}")]
    if running:
        print(f"REFUSED: ReviewHunter is already running on port {running[0]}. Quit it first (Settings > Quit): "
              "this test creates items and collections and shuts the server down.")
        return 2

    # The neighbour on 8765: the user's real one if present, else ours (accepts, never answers).
    blocker = None
    if port_free("127.0.0.1", PREFERRED):
        blocker = socket.socket()
        blocker.bind(("127.0.0.1", PREFERRED))
        blocker.listen()
        neighbour = "test socket that never answers"
    else:
        neighbour = "another program already running on this computer"
    print(f"port {PREFERRED}: {neighbour}")

    keys = {"chromium": native_host.WINDOWS_KEYS["chromium"]} if os.name == "nt" else None
    dirs = None
    if os.name != "nt":
        base = Path.home() / (".config/chromium" if sys.platform != "darwin" else "Library/Application Support/Chromium")
        base.mkdir(parents=True, exist_ok=True)
        dirs = {"chromium": base / "NativeMessagingHosts"}
    before = native_host.status(ROOT, keys=keys, dirs=dirs)[0]
    reg = native_host.register(ROOT, keys=keys, dirs=dirs)
    assert reg.get("ok"), reg

    devtools = free_port()
    profile = tempfile.mkdtemp(prefix="rh-port-profile-")
    env = {**os.environ, "REVIEWHUNTER_HOME": str(home), "REVIEWHUNTER_NO_HTTPS": "1",
           "REVIEWHUNTER_NO_DIALOGS": "1", "REVIEWHUNTER_NO_SHORTCUTS": "1"}
    env.pop("REVIEWHUNTER_PORT", None)                       # the default 8765, as on the user's machine
    browser = subprocess.Popen([find_browser(args.browser), f"--remote-debugging-port={devtools}",
                                f"--user-data-dir={profile}", f"--load-extension={EXT}",
                                f"--disable-extensions-except={EXT}", "--no-first-run", "--no-default-browser-check",
                                "--window-size=1280,900",
                                *([] if args.headed else ["--headless=new"]), "about:blank"], env=env)
    server = ""
    try:
        for _ in range(60):
            try:
                await targets(devtools)
                break
            except OSError:
                time.sleep(0.3)
        await asyncio.sleep(2)
        ext, _ = await page(devtools, f"chrome-extension://{ID}/src/options/options.html")
        await asyncio.sleep(1)
        check("extension loaded", await ext.eval("chrome.runtime.id") == ID)
        version = await ext.eval("chrome.runtime.getManifest().version")
        check("connector 1.5 or later", tuple(int(x) for x in version.split(".")) >= (1, 5, 0), version)

        # 1. start through the helper while another program holds 8765
        t0 = time.time()
        st = await ext.eval("chrome.runtime.sendMessage({type: 'startApp'})")
        server = (st or {}).get("serverUrl", "")
        port = int(server.rsplit(":", 1)[-1]) if server else 0
        check("startApp starts ReviewHunter on a fallback port", bool(st and st.get("online")) and port in FALLBACKS,
              f"{time.time() - t0:.1f} s, {server}, note: {(st or {}).get('note', '')}")
        info = http(f"{server}/api/system/instance") if server and up(server) else {}
        test_library = os.path.normcase(info.get("library", "")) == os.path.normcase(str(home.resolve()))
        check("that server serves the test library", test_library, info.get("library", ""))
        if not test_library:
            server = ""                                # not ours: the cleanup below must not shut it down
            raise RuntimeError("the connector reached a ReviewHunter that is not the test one: stopped before writing")
        stored = await ext.eval("chrome.storage.local.get(null)")
        check("configured address kept, found address remembered apart",
              stored.get("serverUrl") in (None, f"http://127.0.0.1:{PREFERRED}") and stored.get("activeServerUrl") == server,
              json.dumps({k: stored.get(k) for k in ("serverUrl", "activeServerUrl")}))
        check(f"the program on {PREFERRED} is untouched", listening(PREFERRED))

        # 2. open the app: fallback port, bridge injected, page accepted as the app
        win = await ext.eval("chrome.windows.getCurrent().then(w => w.id)")
        res = await ext.eval(f"chrome.runtime.sendMessage({{type: 'openApp', windowId: {win}}})")
        await asyncio.sleep(3)
        tabs = [t for t in await targets(devtools) if t.get("url", "").startswith(f"{server}/")]
        check("openApp opens the app on the fallback port", bool(res and res.get("ok")) and len(tabs) == 1,
              f"{len(tabs)} tab(s)")
        app = await attach(devtools, tabs[0])
        marker = ""
        for _ in range(20):
            marker = await app.eval("document.documentElement.getAttribute('data-reviewhunter-connector') || ''")
            if marker:
                break
            await asyncio.sleep(0.3)
        check("app bridge injected on the fallback port", marker == version, marker)
        await ext.eval("chrome.storage.local.set({acceptHandoffs: false})")   # check the origin, run nothing
        ack = await app.eval("""new Promise((resolve) => {
            const on = (e) => { if (e.data && e.data.type === 'handoff-ack') { removeEventListener('message', on); resolve(e.data); } };
            addEventListener('message', on);
            postMessage({source: 'reviewhunter-app', type: 'handoff', handoff: {item_id: 1, doi: '10.1/x', plan: []}}, location.origin);
            setTimeout(() => resolve({timeout: true}), 8000);
        })""")
        check("the service worker accepts the fallback page as the app", isinstance(ack, dict) and not ack.get("timeout")
              and ack.get("error") == "", json.dumps(ack))
        await ext.eval("chrome.storage.local.set({acceptHandoffs: true})")

        # 3. new collection from the popup (file import page shows the same Save-to picker)
        http(f"{server}/api/items", {"title": "Paper for the popup"}, "POST")
        popup, _ = await page(devtools, f"chrome-extension://{ID}/src/popup/popup.html?import=pdf")
        state = await wait_state(popup)
        check("popup ready", state == "state-file", state)
        await popup.eval("document.getElementById('collection-btn').click()")
        await popup.eval("""(() => { const s = document.getElementById('collection-search');
            s.value = 'E2E fallback collection'; s.dispatchEvent(new Event('input')); })()""")
        create_row = await popup.eval("document.querySelector('#collection-list li.dd-create .dd-name')?.textContent || ''")
        check("typing an unknown name offers to create it", create_row == 'Create "E2E fallback collection"', create_row)
        if shots:
            await popup.send("Emulation.setDeviceMetricsOverride", width=380, height=620, deviceScaleFactor=2, mobile=False)
            await popup.send("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": "light"}])
            await popup.screenshot(shots / "popup_create_row_light.png")
        await popup.eval("""document.getElementById('collection-search').dispatchEvent(
            new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}))""")
        await asyncio.sleep(1.5)
        label = await popup.eval("document.getElementById('collection-label').textContent")
        hint = await popup.eval("document.getElementById('collection-hint').textContent")
        cols = http(f"{server}/connector/collections")
        top = next((c for c in cols if c["name"] == "E2E fallback collection" and c["parent_id"] is None), None)
        check("Enter creates it at the top level and selects it", bool(top) and label == "E2E fallback collection",
              f"label '{label}', hint '{hint}'")

        await popup.eval("document.getElementById('collection-btn').click()")
        await popup.eval("document.getElementById('collection-new-btn').click()")
        await popup.eval(f"""(() => {{ document.getElementById('collection-new-name').value = 'Nested child';
            document.getElementById('collection-new-parent').value = '{top["id"] if top else ""}'; }})()""")
        if shots:
            await popup.screenshot(shots / "popup_new_form_light.png")
        before_state = await wait_state(popup, done=())
        await popup.eval("""document.getElementById('collection-new-name').dispatchEvent(
            new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}))""")
        await asyncio.sleep(1.5)
        after_state = await wait_state(popup, done=())
        label = await popup.eval("document.getElementById('collection-label').textContent")
        check("the form creates it inside the chosen parent", label == "E2E fallback collection / Nested child", label)
        check("Enter in the form never saves the page", before_state == after_state == "state-file",
              f"{before_state} -> {after_state}")
        await popup.eval("document.getElementById('collection-btn').click()")
        await popup.eval("document.getElementById('collection-new-btn').click()")
        await popup.eval(f"""(() => {{ document.getElementById('collection-new-name').value = 'nested CHILD';
            document.getElementById('collection-new-parent').value = '{top["id"] if top else ""}';
            document.getElementById('collection-new-create').click(); }})()""")
        await asyncio.sleep(1.5)
        hint = await popup.eval("document.getElementById('collection-hint').textContent")
        n = sum(1 for c in http(f"{server}/connector/collections") if c["name"].lower() == "nested child")
        check("an existing sibling is reused, not duplicated", n == 1 and "already existed" in hint, f"{n}, '{hint}'")
        if shots:
            await popup.eval("document.getElementById('collection-btn').click()")
            await popup.eval("document.getElementById('collection-new-btn').click()")
            await popup.eval("document.getElementById('collection-new-name').value = 'Reading group'")
            await popup.send("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": "dark"}])
            await popup.screenshot(shots / "popup_new_form_dark.png")
            await popup.send("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": "light"}])

        # 4. popup auto-start after a quit: comes back on a fallback port and shows the library
        http(f"{server}/api/system/shutdown", {}, "POST")
        for _ in range(60):
            if not up(server):
                break
            time.sleep(0.25)
        t0 = time.time()
        popup2, _ = await page(devtools, f"chrome-extension://{ID}/src/popup/popup.html")
        state = await wait_state(popup2)
        conn = await popup2.eval("document.getElementById('conn-text').textContent")
        title = await popup2.eval("document.getElementById('conn').title")
        server = (await ext.eval("chrome.storage.local.get('activeServerUrl')")).get("activeServerUrl", server)
        check("the popup starts it again and shows the library", state != "state-offline" and "item" in conn
              and server in title, f"{time.time() - t0:.1f} s, {state}, '{conn}', '{title}'")
        check(f"the program on {PREFERRED} is still untouched", listening(PREFERRED))
    finally:
        try:
            if server:
                http(f"{server}/api/system/shutdown", {}, "POST")
        except OSError:
            pass
        browser.terminate()
        try:
            browser.wait(timeout=20)
        except subprocess.TimeoutExpired:
            browser.kill()
        if not before["registered"]:
            native_host.unregister(ROOT, keys=keys, dirs=dirs)
        shutil.rmtree(profile, ignore_errors=True)
        if blocker:
            blocker.close()
    failed = [c for c in checks if not c[1]]
    print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
    if args.json:
        Path(args.json).write_text(json.dumps([{"check": c, "ok": o, "detail": d} for c, o, d in checks], indent=2),
                                   encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--browser", default="")
    p.add_argument("--headed", action="store_true")
    p.add_argument("--shots", default="", help="folder for popup screenshots")
    p.add_argument("--json", default="", help="write the checks as JSON")
    sys.exit(asyncio.run(run(p.parse_args())))
