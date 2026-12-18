"""The private Pages projection must never publish backups or change the source library."""
import gzip
import hashlib
import json
import os
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import unquote

import pytest

from doi_hunter_web import config, db, gdrive, web_sync


def finish():
    for _ in range(500):
        result = web_sync.status()
        if not result["busy"]:
            return result
        time.sleep(0.01)
    pytest.fail("Web sync did not finish")


@pytest.fixture
def desktop(library, tmp_path, sample_pdf):
    root = tmp_path / "Drive"
    root.mkdir()
    config.update_settings({"drive_mode": "desktop", "drive_desktop_root": str(root)})
    conn = db.get_conn()
    conn.execute("""INSERT INTO items(id,title,abstract,authors,keywords,notes,file_path,starred)
                    VALUES (1,'A paper','Summary','["Researcher"]','["Memory"]','private',?,1)""", (str(sample_pdf),))
    conn.execute("INSERT INTO items(id,title,deleted_at) VALUES (2,'Deleted','yesterday')")
    conn.execute("INSERT INTO attachments(id,item_id,path) VALUES(3,1,?)", (str(sample_pdf),))
    conn.execute("INSERT INTO fulltext_fts(content,attachment_id,item_id) VALUES('PDF words',3,1)")
    conn.execute("INSERT INTO collections(id,name) VALUES(1,'Parent')")
    conn.execute("INSERT INTO collections(id,name,parent_id) VALUES(2,'Study',1)")
    conn.execute("INSERT INTO item_collections VALUES(1,2)")
    conn.execute("INSERT INTO tags(id,name) VALUES(1,'Topic')")
    conn.execute("INSERT INTO item_tags VALUES(1,1)")
    return root


def test_private_projection_and_repeat(desktop, sample_pdf):
    assert not web_sync.start()["enabled"]
    assert not list(desktop.iterdir())
    web_sync.start(enable=True)
    state = finish()
    assert state["error"] == ""
    assert state["count"] == state["copies"] == 1
    dest = desktop / state["folder"]
    manifest = dest / web_sync.MANIFEST
    text = gzip.decompress(manifest.read_bytes()).decode()
    for secret in ["private", "Deleted", "notes", "path", "settings", str(sample_pdf), "drive_file_id"]:
        assert secret not in text
    data = json.loads(text)
    assert data["format"] == 1
    paper, = data["papers"]
    assert paper["collections"] == ["Parent / Study"]
    assert paper["keywords"] == ["Memory"] and paper["terms"] == ["Topic"]
    assert paper["starred"] and paper["authors"] == ["Researcher"]
    assert "PDF words" in paper["fulltext"]
    pdf, = paper["pdfs"]
    assert (dest / pdf).read_bytes() == sample_pdf.read_bytes()
    stamps = {p: p.stat().st_mtime_ns for p in dest.iterdir()}
    web_sync.start()
    assert finish()["error"] == ""
    assert stamps == {p: p.stat().st_mtime_ns for p in dest.iterdir()}
    db.get_conn().execute("UPDATE items SET deleted_at='today' WHERE id=1")
    web_sync.start()
    assert finish()["count"] == 0
    assert json.loads(gzip.decompress(manifest.read_bytes()))["papers"] == []
    assert sample_pdf.is_file()


def test_opts_missing_files_and_pause(desktop, tmp_path):
    fake = tmp_path / "not-a.pdf"
    fake.write_text("secret")
    db.get_conn().execute("INSERT INTO attachments(item_id,path) VALUES(1,?)", (str(fake),))
    web_sync.start(enable=True, text=False, pdfs=False)
    state = finish()
    target = desktop / state["folder"] / web_sync.MANIFEST
    paper = json.loads(gzip.decompress(target.read_bytes()))["papers"][0]
    assert not paper["fulltext"] and not paper["pdfs"]
    assert not web_sync.pause()["enabled"]
    assert not web_sync.start()["enabled"]
    web_sync.start(enable=True)
    assert finish()["missing"] == 1
    assert len(list(target.parent.glob("*.pdf"))) == 1
    path = tmp_path / "Other"
    path.mkdir()
    config.update_settings({"drive_desktop_root": str(path)})
    web_sync.start()
    assert "changed" in finish()["error"]
    assert not list(path.iterdir())


def test_retry_keeps_last_version(desktop, monkeypatch):
    web_sync.start(enable=True)
    state = finish()
    manifest = desktop / state["folder"] / web_sync.MANIFEST
    old = manifest.read_bytes()
    db.get_conn().execute("UPDATE items SET title='New title' WHERE id=1")
    monkeypatch.setattr(web_sync, "MAX_BYTES", 10)
    web_sync.start()
    assert finish()["error"]
    assert manifest.read_bytes() == old
    monkeypatch.setattr(web_sync, "MAX_BYTES", 1000000)
    stop = threading.Event()
    thread = threading.Thread(target=web_sync.scheduler_loop, args=(stop, .05))
    thread.start()
    try:
        for _ in range(100):
            try:
                if manifest.read_bytes() != old:
                    break
            except PermissionError:
                pass  # Windows: the file is being replaced at this instant.
            time.sleep(.02)
    finally:
        stop.set()
        thread.join()
    assert not finish()["error"]
    assert b"New title" in gzip.decompress(manifest.read_bytes())


def test_private_api_folder_and_account_binding(desktop, monkeypatch):
    config.update_settings({"drive_mode": "api"})
    gdrive._token_path().write_text("{}", encoding="utf-8")  # A linked Google account.
    service = MagicMock()
    monkeypatch.setattr(gdrive, "_service", lambda: service)
    account = service.about.return_value.get.return_value.execute
    account.return_value = {"user": {"permissionId": "owner"}}
    files = service.files.return_value
    folder = dict(id="folder", ownedByMe=True, shared=False)
    files.create.return_value.execute.return_value = folder
    files.get.return_value.execute.return_value = folder
    files.list.return_value.execute.return_value = {"files": []}
    web_sync.start(enable=True)
    assert not finish()["error"]
    folder_request, manifest, pdf = [call.kwargs for call in files.create.call_args_list]
    assert "parents" not in folder_request["body"]
    assert pdf["body"]["parents"] == ["folder"]
    assert manifest["body"]["name"] == web_sync.MANIFEST
    preview = manifest["media_body"]
    first = json.loads(gzip.decompress(preview.getbytes(0, preview.size())))
    assert first["sync"]["pdfsPending"] and first["papers"][0]["pdfs"] == []
    media = files.update.call_args.kwargs["media_body"]
    payload = media.getbytes(0, media.size())
    final = json.loads(gzip.decompress(payload))
    assert not final["sync"]["pdfsPending"] and final["papers"][0]["pdfs"]
    files.update.reset_mock()
    assert b"A paper" in gzip.decompress(payload)
    files.list.return_value.execute.return_value = {"files": [
        dict(folder, id="pdf", name=pdf["body"]["name"], size=pdf["media_body"].size()),
        dict(folder, id="manifest", name=web_sync.MANIFEST, md5Checksum=hashlib.md5(payload).hexdigest())]}
    web_sync.start()
    assert not finish()["error"]
    assert files.create.call_count == 3
    files.update.assert_not_called()
    db.get_conn().execute("UPDATE items SET title='Updated' WHERE id=1")
    web_sync.start()
    assert not finish()["error"]
    assert files.update.call_args.kwargs["fileId"] == "manifest"
    files.get.return_value.execute.return_value = dict(folder, shared=True)
    web_sync.start()
    assert "private" in finish()["error"]
    account.return_value = {"user": {"permissionId": "different"}}
    web_sync.start()
    assert "account changed" in finish()["error"]
    assert files.update.call_count == 1 and files.create.call_count == 3


@pytest.mark.skipif(os.name != "nt", reason="only Windows refuses to replace a file that is open")
def test_state_is_saved_while_the_interface_reads_it(library):
    """2.13.2 raised PermissionError here: the sync thread ended and its state was lost."""
    web_sync._save({"folder": "before"})
    reader = open(web_sync._state_path(), "rb")  # The Settings page polling the state.
    threading.Timer(0.2, reader.close).start()
    web_sync._save({"folder": "after"})
    assert web_sync._read() == {"folder": "after"}


def test_setup_requires_drive(library):
    with pytest.raises(ValueError):
        web_sync.start(enable=True)
    assert not web_sync.status()["enabled"]


def submit(root, operation, *, external=False, tamper=False):
    import hmac
    import uuid

    state = web_sync._read()
    batch = uuid.uuid4().hex
    target = root / state["inbox" if external else "folder"]
    target.mkdir(exist_ok=True)
    payload = json.dumps({"id": batch, "changes": [operation]})
    mac = hmac.new(bytes.fromhex(state["key"]), payload.encode(), hashlib.sha256).hexdigest()
    (target / f"rh-edit-{batch}.json").write_text(json.dumps({"mac": "bad" if tamper else mac, "payload": payload}))
    web_sync.start()
    result = finish()
    assert not result["error"]
    data = json.loads(gzip.decompress((root / state["folder"] / web_sync.MANIFEST).read_bytes()))
    return data["sync"]["receipts"].get(batch), data["papers"]


def test_edit_round_trip_and_replay(desktop):
    from doi_hunter_web import catalog

    catalog.create_note(1, "<p>Other note</p>")
    web_sync.start(enable=True)
    assert not finish()["error"]
    base = web_sync._library(False)[0][1]["revision"]
    op = dict(action="edit", id=1, base=base, values={"title": "New title", "authors": ["A. B."],
              "keywords": ["mine"], "starred": False, "doi": "10.1234/EX", "year": 2023,
              "collections": ["Parent / Published"], "note": "<script>unsafe</script> & hello"})
    result, papers = submit(desktop, op, external=True)
    assert result == "ok"
    paper = papers[0]
    assert paper["keywords"] == ["mine"] and paper["terms"] == ["Topic"]
    assert paper["collections"] == ["Parent / Published"]
    assert paper["title"] == "New title" and paper["doi"] == "10.1234/ex" and paper["year"] == 2023
    assert not paper["starred"]
    assert paper["note"] == "<script>unsafe</script> & hello"
    notes = catalog.list_notes(item_id=1)
    assert len(notes) == 2 and not any("<script>" in n["html"] for n in notes)
    result, _ = submit(desktop, dict(action="trash", id=1, base=base))
    assert result == "conflict" and not catalog.get_item(1)["deleted_at"]
    assert len(finish()["conflicts"]) == 1
    result, papers = submit(desktop, dict(action="trash", id=1, base=paper["revision"]))
    assert result == "ok" and not papers and catalog.get_item(1)["deleted_at"]
    assert len(finish()["conflicts"]) == 1


def test_no_untrusted_or_stale_writes(desktop):
    web_sync.start(enable=True)
    assert not finish()["error"]
    base = web_sync._library(False)[0][1]["revision"]
    op = dict(action="edit", id=1, base=base, values={"title": "Web"})
    result, papers = submit(desktop, op, tamper=True)
    assert result is None and finish()["invalid"] == 1
    assert papers[0]["title"] == "A paper"
    assert submit(desktop, {**op, "values": {"file_path": "/new"}})[0] == "conflict"
    db.get_conn().execute("UPDATE items SET title='Desktop' WHERE id=1")
    result, papers = submit(desktop, op)
    assert result == "conflict" and papers[0]["title"] == "Desktop"


def test_add_pdf_and_no_duplicates(desktop, sample_pdf):
    import base64

    web_sync.start(enable=True)
    assert not finish()["error"]
    op = {"action": "add", "values": {"title": "From web", "starred": True, "note": "Hello"},
          "pdf": base64.b64encode(sample_pdf.read_bytes()).decode(), "text": "Indexed content"}
    result, papers = submit(desktop, op)
    assert result == "ok"
    new = papers[0]
    assert new["title"] == "From web" and new["starred"] and new["note"] == "Hello"
    assert "Indexed content" in new["fulltext"] and new["pdfs"]
    result, papers = submit(desktop, op)
    assert result == "conflict" and len(papers) == 2
    web_sync.start()
    assert finish()["count"] == 2
    assert db.get_conn().execute("SELECT COUNT(*) FROM web_receipts").fetchone()[0] == 2


# --------------------------------------------------------------------------------------
# Automatic setup: the desktop decides everything and hands a pairing link to the browser.
# --------------------------------------------------------------------------------------

GRANT = dict(client_id="123-desk.apps.googleusercontent.com", client_secret="desktop-secret",
             refresh_token="1//refresh-token")


def link_google(monkeypatch, account="owner"):
    """Simulate a linked Google account: a token file plus a mocked Drive service."""
    gdrive._token_path().write_text("{}", encoding="utf-8")
    service = MagicMock()
    monkeypatch.setattr(gdrive, "_service", lambda: service)
    monkeypatch.setattr(gdrive, "_credentials", lambda: SimpleNamespace(**GRANT))
    service.about.return_value.get.return_value.execute.return_value = {"user": {"permissionId": account}}
    files = service.files.return_value
    folder = dict(id="folder", ownedByMe=True, shared=False)
    files.create.return_value.execute.return_value = folder
    files.get.return_value.execute.return_value = folder
    files.list.return_value.execute.return_value = {"files": []}
    return service


def decode(link):
    """Read a pairing link the way the online app does."""
    address, code = link.split("#pair=")
    assert address == web_sync.SITE + web_sync.PAIR_PAGE
    version, client, secret, token, folder = [unquote(field) for field in code.split(",")]
    return {"v": int(version), "client": client + ".apps.googleusercontent.com", "secret": secret,
            "token": token, "folder": folder}


def test_pairing_is_one_action_from_local_only(desktop, monkeypatch):
    """The reported dead end: account linked, storage mode "Local only", web sync off."""
    config.update_settings({"drive_mode": "none", "drive_desktop_root": ""})
    assert web_sync.status()["via"] == ""
    service = link_google(monkeypatch)
    before = web_sync.status()
    assert before["via"] == "api" and not before["enabled"]
    result = web_sync.pairing()
    state = finish()
    assert state["enabled"] and not state["error"] and state["count"] == 1
    assert decode(result["link"]) == {"v": 1, "client": GRANT["client_id"], "secret": GRANT["client_secret"],
                                      "token": GRANT["refresh_token"], "folder": "folder"}
    # Storage and backups stay "Local only": opening the library online is not a backup choice.
    assert config.get_settings()["drive_mode"] == "none"
    # The credential is only in the link: never in what the interface polls or stores.
    public = json.dumps([result["web"], web_sync.status(), web_sync._read()])
    assert GRANT["refresh_token"] not in public and GRANT["client_secret"] not in public
    # Asking again returns the same pairing and creates nothing new in Drive.
    created = service.files.return_value.create.call_count
    assert web_sync.pairing()["link"] == result["link"]
    finish()
    assert service.files.return_value.create.call_count == created


def test_pairing_needs_a_linked_google_account(desktop, monkeypatch):
    """A Drive for desktop folder has no credential to hand over."""
    assert web_sync.status()["via"] == "folder"
    with pytest.raises(ValueError, match="Google Drive API"):
        web_sync.pairing()
    assert not web_sync.status()["enabled"]
    # A token that can no longer be renewed asks for a reconnection instead of a broken link.
    link_google(monkeypatch)
    monkeypatch.setattr(gdrive, "_credentials", lambda: None)
    with pytest.raises(ValueError, match="Reconnect"):
        web_sync.pairing()
    assert not web_sync.status()["enabled"]


def test_folder_library_stays_until_it_is_paired(desktop, monkeypatch):
    web_sync.start(enable=True)
    folder = finish()["folder"]
    link_google(monkeypatch)
    # Linking an account does not move a library that is already syncing.
    assert web_sync.status()["via"] == "folder"
    web_sync.start()
    assert not finish()["error"] and web_sync._read()["destination"] == str(desktop.resolve())
    # Pairing needs the Drive API, so it moves the library there.
    grant = decode(web_sync.pairing()["link"])
    state = finish()
    assert grant["folder"] == "folder" and not state["error"] and state["enabled"]
    assert web_sync._read()["destination"] == "api" and state["folder"] != folder
    assert config.get_settings()["drive_mode"] == "desktop"  # PDF storage is left alone.


def test_reconnecting_google_keeps_or_replaces_the_library(desktop, monkeypatch, sample_pdf):
    import httplib2
    from googleapiclient.errors import HttpError

    service = link_google(monkeypatch)
    files = service.files.return_value
    web_sync.start(enable=True)
    assert not finish()["error"]
    first = web_sync._read()
    uploads = files.create.call_count

    # Same account after a disconnection: same folder, same key, nothing uploaded twice.
    web_sync.pause(reset=True)
    # Drive already holds the library file and the PDF copy of the first run.
    files.list.return_value.execute.return_value = {"files": [
        dict(id="manifest", name=web_sync.MANIFEST, ownedByMe=True, shared=False, md5Checksum="older"),
        dict(id="pdf", name=next(iter(first["cache"].values()))["name"], size=sample_pdf.stat().st_size,
             ownedByMe=True, shared=False)]}
    web_sync.start(enable=True)
    assert not finish()["error"]
    same = web_sync._read()
    assert (same["folder"], same["key"], same["folder_id"]) == (first["folder"], first["key"], "folder")
    assert "reset" not in same and files.create.call_count == uploads

    # The folder was deleted in Drive meanwhile: a new private library replaces it.
    web_sync.pause(reset=True)
    files.get.return_value.execute.side_effect = [HttpError(httplib2.Response({"status": 404}), b""),
                                                  dict(id="folder", ownedByMe=True, shared=False)]
    files.list.return_value.execute.return_value = {"files": []}
    web_sync.start(enable=True)
    assert not finish()["error"]
    replaced = web_sync._read()
    assert replaced["folder"] != first["folder"] and replaced["key"] != first["key"]
    files.get.return_value.execute.side_effect = None

    # Another Google account: its library also starts fresh, and pairing waits for the new folder.
    web_sync.pause(reset=True)
    service.about.return_value.get.return_value.execute.return_value = {"user": {"permissionId": "someone-else"}}
    files.create.return_value.execute.return_value = dict(id="other-folder", ownedByMe=True, shared=False)
    files.get.return_value.execute.return_value = dict(id="other-folder", ownedByMe=True, shared=False)
    grant = decode(web_sync.pairing()["link"])
    assert not finish()["error"]
    other = web_sync._read()
    assert grant["folder"] == other["folder_id"] == "other-folder"
    assert other["account"] == "someone-else" and other["folder"] not in (first["folder"], replaced["folder"])


def test_disconnect_cancels_the_grant_and_reports_it(desktop, monkeypatch):
    """Disconnect is the only way to cut off paired browsers, so it must say whether it worked."""
    import requests

    sent = []

    def google(answer):
        """Make the next cancel request end with this HTTP status, or fail when given an error."""
        def post(url, data=None, timeout=None):
            sent.append((url, data))
            if isinstance(answer, Exception):
                raise answer
            return SimpleNamespace(status_code=answer, text='{"error": "invalid_token"}' if answer == 400 else "")
        monkeypatch.setattr(requests, "post", post)

    def linked():
        # An expired access token on purpose: cancelling must not depend on renewing it first.
        gdrive._token_path().write_text(json.dumps({"token": "old-access", "refresh_token": "1//refresh-token"}),
                                        encoding="utf-8")

    # Google confirms. The refresh token itself is sent, in the request body (never in the address).
    linked()
    google(200)
    assert gdrive.disconnect_api() == {"ok": True, "revoked": True}
    assert sent == [(gdrive.REVOKE_URL, {"token": "1//refresh-token"})]
    assert not gdrive._token_path().exists()

    # Google already forgot the token: nothing is left to cancel.
    linked()
    google(400)
    assert gdrive.disconnect_api()["revoked"] is True

    # No network: this computer is disconnected, but the user is told browsers may still work.
    linked()
    google(requests.ConnectionError("offline"))
    assert gdrive.disconnect_api() == {"ok": True, "revoked": False}
    assert not gdrive._token_path().exists()

    # Google refuses for another reason: also reported.
    linked()
    google(503)
    assert gdrive.disconnect_api()["revoked"] is False

    # Nothing linked: nothing to cancel, and no request is made.
    sent.clear()
    assert gdrive.disconnect_api() == {"ok": True, "revoked": True}
    assert sent == []
