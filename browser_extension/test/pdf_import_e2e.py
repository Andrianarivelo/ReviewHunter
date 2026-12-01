"""Exercise PDF imports in real Chromium and isolated ReviewHunter libraries.

Run from the repository root with its virtual environment:
    python browser_extension/test/pdf_import_e2e.py --pdf <existing-paper.pdf>

Use the Aarde et al. 2017 paper (DOI 10.1016/j.pbb.2017.10.008) as the fixture.
Add --viewer to test the toolbar and file picker with any readable PDF.
The supplied PDF is read once and copied to a temporary HTTP fixture. All database
writes go to temporary libraries. No browser, network, or application APIs are mocked.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from extension_e2e import find_browser, prepare_extension, http_json
from extension_launch_e2e import attach, page as open_tab, targets
from ui_snapshot import CDP, free_port

DOI = "10.1016/j.pbb.2017.10.008"
TITLE = "High ambient temperature facilitates the acquisition of 3,4-methylenedioxymethamphetamine (MDMA) self-administration"


def stop(process):
    """Close only the subprocess started by this test."""
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=10)


async def wait_for(check, description: str, timeout: int = 20):
    """Wait for a browser condition and label the failure if it times out."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := await check():
            return result
        await asyncio.sleep(0.2)
    raise AssertionError(f"Timed out waiting for {description}")


async def viewer_scenario(extension_id: str, debug_port: int, server: str,
                          pdf_url: str, pdf_path: Path, digest: str) -> dict:
    """Use the production popup for local and web tabs, including file access denial."""
    base = f"chrome-extension://{extension_id}/src/popup/popup.html"
    local, _ = await open_tab(debug_port, pdf_path.as_uri())
    await local.send("Page.navigate", url=f"{pdf_path.as_uri()}#page=4")
    web, _ = await open_tab(debug_port, pdf_url)
    web_endpoint, _ = await open_tab(debug_port, pdf_url.replace("/main.pdf?", "/download?"))
    cfg, _ = await open_tab(debug_port, "chrome://extensions")

    async def set_file_access(allowed: bool):
        """Use the same Chromium configuration setting as the extension details page."""
        allowed_js = json.dumps(allowed)
        await cfg.eval("chrome.developerPrivate.updateExtensionConfiguration("
                       f"{{extensionId: '{extension_id}', fileAccess: {allowed_js}}}).then(() => true)")

        async def enabled():
            return await cfg.eval("chrome.developerPrivate.getExtensionsInfo({includeDisabled: true}).then(list => "
                                  f"list.some(ext => ext.id === '{extension_id}' && ext.state === 'ENABLED'"
                                  f" && ext.fileAccess?.isActive === {allowed_js}))")

        # Chromium unloads extension pages when the permission changes.
        await wait_for(enabled, f"the reloaded extension with file access = {allowed}")
        options, _ = await open_tab(debug_port, f"chrome-extension://{extension_id}/src/options/options.html")

        async def applied():
            return await options.eval(
                f"chrome.extension?.isAllowedFileSchemeAccess().then(value => value === {allowed_js})")

        await wait_for(applied, f"file access = {allowed}")
        return options

    async def popup_for(document):
        """Run the actual popup while the PDF remains the window's active tab."""
        await document.send("Page.bringToFront")
        # A regular background target exposes the production popup to DevTools
        # without stealing the active tab from the built-in PDF viewer.
        await options.eval(f"chrome.tabs.create({{url: '{base}', active: false}}).then(() => true)")

        async def popup_target():
            return next((target for target in await targets(debug_port) if target["url"] == base), None)

        return await attach(debug_port, await wait_for(popup_target, "the connector popup"))

    async def visible(ui, element: str):
        return await ui.eval(f"Boolean(document.getElementById('{element}')?.checkVisibility())")

    async def verify(ui, collection: str):
        await wait_for(lambda: visible(ui, "btn-save"), "the import button")
        await ui.eval("document.getElementById('btn-save').click()")
        await wait_for(lambda: visible(ui, "result"), "the verified import result", timeout=180)
        outcome = await ui.eval("document.getElementById('result').innerText")
        assert outcome.startswith("Saved with its PDF"), outcome
        items = http_json(f"{server}/api/items")
        assert len(items) == 1, items
        status = http_json(f"{server}/connector/item/{items[0]['id']}")
        assert status["collections"].count(collection) == 1, status
        assert status["has_pdf"] and len(status["attachments"]) == 1, status
        assert hashlib.sha256(Path(items[0]["file_path"]).read_bytes()).hexdigest() == digest
        return items[0]["id"]

    checks = {}
    for mode, source in (("local", local), ("picker", local), ("web", web), ("web endpoint", web_endpoint)):
        collection = f"PDF {mode}"
        destination = http_json(f"{server}/api/collections", {"name": collection}, server)["id"]
        options = await set_file_access(mode == "local")
        await options.eval(f"chrome.storage.local.set({{lastCollectionId: {destination}}})")
        popup = await popup_for(source)
        await wait_for(lambda: visible(popup, "state-pdf"), f"the {mode} PDF popup")
        import_ui = popup
        if mode == "picker":
            assert not await visible(popup, "btn-save")
            await popup.eval("document.getElementById('btn-pdf-file').click()")

            async def picker_target():
                return next((target for target in await targets(debug_port) if target["url"].startswith(f"{base}?import=pdf")), None)

            import_ui = await attach(debug_port, await wait_for(picker_target, "the picker tab"))
            await wait_for(lambda: visible(import_ui, "pdf-file-input"), "the PDF file input")
            document = await import_ui.send("DOM.getDocument")
            node = await import_ui.send("DOM.querySelector", nodeId=document["root"]["nodeId"], selector="#pdf-file-input")
            await import_ui.send("DOM.setFileInputFiles", nodeId=node["nodeId"], files=[str(pdf_path)])
            await import_ui.eval("document.getElementById('note-toggle').click(); document.getElementById('note').value = 'Checked with the file picker'; document.getElementById('tag-input').value = 'picker-test'")
        start = time.monotonic()
        item_id = await verify(import_ui, collection)
        checks[mode] = {"item_id": item_id, "seconds": round(time.monotonic() - start, 2)}
        print(f"PASS: {mode} import ({checks[mode]['seconds']:.2f} s)", flush=True)
        if mode == "picker":
            item = http_json(f"{server}/api/items")[0]
            assert item["note_count"] == 1
            assert any((tag if isinstance(tag, str) else tag["name"]) == "picker-test" for tag in item["tags"])
        # Close only the test UI, leaving both documents open for the next run.
        await popup.ws.close()
        if import_ui is not popup:
            await import_ui.ws.close()
        await options.eval("chrome.tabs.query({}).then(tabs => chrome.tabs.remove("
                           f"tabs.filter(tab => tab.url?.startsWith('{base}')).map(tab => tab.id)))")
        await options.ws.close()
    for tab in (cfg, web_endpoint, web, local):
        await tab.ws.close()
    return {"scenario": "PDF viewer and file picker", "ok": True, "checks": checks, "sha256": digest}


async def scenario(pdf_url: str, digest: str, seeded: bool, folder: Path, viewer_pdf: Path | None = None) -> dict:
    """Run one fresh browser against one fresh library and assert the resulting record."""
    import websockets

    port, debug_port = free_port(), free_port()
    server = f"http://127.0.0.1:{port}"
    home = folder / ("existing" if seeded else "new")
    home.mkdir()
    (home / "settings.json").write_text(json.dumps({"auto_retrieve_pdf_metadata": False}))
    env = {**os.environ, "REVIEWHUNTER_HOME": str(home), "REVIEWHUNTER_PORT": str(port)}
    # Explicitly isolate papers as well if the caller normally overrides their location.
    env["REVIEWHUNTER_PAPERS_DIR"] = str(home / "papers")
    logfile = (home / "server.log").open("w", encoding="utf-8")
    service = subprocess.Popen([sys.executable, "-m", "uvicorn", "doi_hunter_web.server:app", "--host", "127.0.0.1", "--port", str(port)], cwd=ROOT, env=env, stdout=logfile, stderr=logfile)
    browser = None
    ext = None
    try:
        for _ in range(100):
            try:
                http_json(f"{server}/connector/ping")
                break
            except OSError:
                await asyncio.sleep(0.2)
        expected_id = None
        if seeded:
            record = http_json(f"{server}/api/items", {"item_type": "journalArticle", "title": TITLE, "field_values": {"DOI": DOI}}, server)
            expected_id = record["id"]
        ext = prepare_extension(server)
        # --load-extension grants file access in Chromium. Load the viewer test
        # as an unpacked extension like a normal install so the switch is effective.
        install_flags = (["--enable-unsafe-extension-debugging"] if viewer_pdf
                         else [f"--load-extension={ext}", f"--disable-extensions-except={ext}"])
        browser = subprocess.Popen([find_browser(), "--headless=new", f"--remote-debugging-port={debug_port}",
                                    f"--user-data-dir={home / 'chrome'}", *install_flags,
                                    "--no-first-run", "--no-default-browser-check", "about:blank"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if viewer_pdf:
            version_url = f"http://127.0.0.1:{debug_port}/json/version"

            async def browser_target():
                try:
                    return http_json(version_url)["webSocketDebuggerUrl"]
                except OSError:
                    return None

            debug_url = await wait_for(browser_target, "the browser DevTools server")
            cfg, _ = await open_tab(debug_port, "chrome://extensions")
            await cfg.eval("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}).then(() => true)")
            await cfg.ws.close()
            async with websockets.connect(debug_url) as ws:
                cdp = CDP(ws)
                listener = asyncio.create_task(cdp.listen())
                try:
                    extension_id = (await cdp.send("Extensions.loadUnpacked", path=str(ext)))["id"]
                finally:
                    listener.cancel()
            return await viewer_scenario(extension_id, debug_port, server, pdf_url, viewer_pdf, digest)
        worker = None
        for _ in range(100):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{debug_port}/json") as response:
                    targets = json.load(response)
                worker = next((target for target in targets if target["type"] == "service_worker" and target["url"].endswith("/src/background.js")), None)
                if worker:
                    break
            except OSError:
                pass
            await asyncio.sleep(0.2)
        assert worker, "ReviewHunter extension failed to load"
        extension_id = worker["url"].split("/")[2]
        page = next(target for target in targets if target["type"] == "page")
        async with websockets.connect(page["webSocketDebuggerUrl"], max_size=50 * 1024 * 1024) as ws:
            cdp = CDP(ws)
            listener = asyncio.create_task(cdp.listen())
            try:
                await cdp.send("Runtime.enable")
                await cdp.send("Page.enable")
                await cdp.send("Page.navigate", url=f"chrome-extension://{extension_id}/src/options/options.html")
                await asyncio.sleep(2)
                # Send the popup's production message protocol to the actual service worker.
                # The PDF opens in a real viewer tab; PDF fetch and multipart upload are real.
                await cdp.eval("globalThis.__pdfImportResult = null; globalThis.__pdfImportSteps = [];")
                expression = """(async () => {
                    const tab = await chrome.tabs.create({url: PDF_URL, active: false});
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    const port = chrome.runtime.connect({name: 'rh-save'});
                    port.onMessage.addListener(message => {
                        if (message.type === 'progress') globalThis.__pdfImportSteps = message.steps;
                        if (message.type === 'done') {globalThis.__pdfImportResult = message.result; port.disconnect();}
                    });
                    port.postMessage({type: 'save', request: {tabId: tab.id,
                        detection: {kind: 'pdf', url: PDF_URL, items: [{title: 'main', item_type: 'document'}]},
                        tags: ['e2e-pdf'], note: 'Real Chromium PDF import'}});
                })().catch(error => {globalThis.__pdfImportResult = {error: String(error)}}); 'started'""".replace("PDF_URL", json.dumps(pdf_url))
                await cdp.eval(expression)
                start = time.monotonic()
                result = None
                while time.monotonic() - start < 180:
                    result = await cdp.eval("globalThis.__pdfImportResult")
                    if result is not None:
                        break
                    await asyncio.sleep(0.5)
                assert result and result.get("ok"), {"result": result, "steps": await cdp.eval("globalThis.__pdfImportSteps")}
                items = http_json(f"{server}/api/items")
                assert len(items) == 1, items
                item = items[0]
                assert item["doi"] == DOI, item
                assert item["title"] == TITLE, item
                assert len(item["creators"]) == 3 and item["year"] == 2017, item
                assert item["journal"] and item["publisher"] and item["pages"] == "38-49", item
                assert item["note_count"] == 1 and "e2e-pdf" in [tag if isinstance(tag, str) else tag["name"] for tag in item["tags"]], item
                assert result["itemIds"] == [item["id"]], result
                if expected_id is not None:
                    assert item["id"] == expected_id, item
                stored = Path(item["file_path"])
                assert stored.name.startswith("Aarde et al - 2017 - "), stored.name
                assert hashlib.sha256(stored.read_bytes()).hexdigest() == digest, "PDF bytes changed"
                return {"scenario": "existing reference" if seeded else "new reference", "ok": True, "seconds": round(time.monotonic() - start, 2), "item_id": item["id"], "filename": stored.name, "doi": item["doi"], "creators": len(item["creators"]), "pages": item["pages"], "sha256": digest}
            finally:
                listener.cancel()
    finally:
        if browser:
            stop(browser)
        stop(service)
        logfile.close()
        if ext:
            shutil.rmtree(ext.parent, ignore_errors=True)


async def run(args):
    """Read the fixture without modifying it, then run both independent scenarios."""
    data = Path(args.pdf).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    folder = Path(tempfile.mkdtemp(prefix="rh-pdf-import-e2e-"))
    (folder / "source.pdf").write_bytes(data)

    class PdfHandler(BaseHTTPRequestHandler):
        """Serve the real PDF from a URL shaped like the reported publisher URL."""
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=3600")
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            """Keep test output focused on outcomes."""

    http = ThreadingHTTPServer(("127.0.0.1", 0), PdfHandler)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{http.server_port}/main.pdf?X-Amz-Security-Token=" + "a%2Bb" * 600
    try:
        results = []
        for seeded in ((False,) if args.viewer else (True, False)):
            outcome = await scenario(url, digest, seeded, folder, Path(args.pdf).resolve() if args.viewer else None)
            results.append(outcome)
            print(json.dumps(outcome), flush=True)
        (folder / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(f"PASS: real Chromium imports; artifacts {folder}")
    finally:
        http.shutdown()
        http.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pdf", required=True, help="Path to the test PDF; read-only")
    parser.add_argument("--viewer", action="store_true", help="Test the popup and picker with any readable PDF")
    asyncio.run(run(parser.parse_args()))
