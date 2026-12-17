"""Opt-in, two-way desktop library sync for ReviewHunter on GitHub Pages.

The local state (including the destination binding and file cache) is separate
from settings and backups. The first snapshot can be read while PDFs upload.
Only the final manifest references the completed PDF copies.
"""
from __future__ import annotations

import gzip
import hashlib
import secrets
import io
import logging
import json
import os
import re
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import config, gdrive, web_edits
from .db import tx

MANIFEST = "ReviewHunter-web-v1.json.gz"
MAX_BYTES = 128 * 1024 * 1024
_lock = threading.Lock()
_cancel = threading.Event()
_progress = ""


class SyncError(Exception):
    """A message safe to display in Settings."""


def _state_path():
    return config.google_dir() / "web-sync.json"


def _read():
    try:
        return json.loads(_state_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _atomic(target, source):
    with tempfile.NamedTemporaryFile(dir=target.parent, suffix=".part", delete=False) as f:
        temp = Path(f.name)
        try:
            shutil.copyfileobj(source, f)
            f.close()
            temp.replace(target)
        finally:
            f.close()
            temp.unlink(missing_ok=True)


def _save(state):
    _atomic(_state_path(), io.BytesIO(json.dumps(state).encode()))


def _destination():
    settings = config.get_settings()
    mode = settings.get("drive_mode")
    if mode == "desktop" and settings.get("drive_desktop_root"):
        return str(Path(settings["drive_desktop_root"]).resolve())
    return "api" if mode == "api" else ""


def status():
    busy = _lock.locked()
    state = _read()
    review = []
    if state:
        web_edits.setup()
        review = web_edits.conflicts()
    return {"conflicts": review, "invalid": state.get("invalid", 0), **{k: state.get(k) for k in ("folder", "checked", "count", "copies", "missing", "error")},
            "enabled": bool(state.get("enabled")), "busy": busy, "progress": _progress,
            "preparing": bool(state.get("preparing")),
            "pdfs": state.get("pdfs", True), "text": state.get("text", True)}


def _list(value):
    try:
        values = json.loads(value or "[]")
        return [s for s in values if isinstance(s, str) and s] if isinstance(values, list) else []
    except ValueError:
        return []


def _library(include_text):
    """Take a consistent read, releasing SQLite before doing any Drive I/O."""
    papers, paths = {}, {}
    with tx() as db:
        notes = web_edits.notes(db)
        for row in db.execute("""SELECT id,title,doi,authors,year,journal,abstract,keywords,subjects,
                                 starred,file_path,added_at,updated_at,creators FROM items WHERE deleted_at IS NULL
                                 ORDER BY added_at DESC, id DESC"""):
            key = row["id"]
            papers[key] = dict(id=key, title=row["title"] or "Untitled", doi=row["doi"] or "",
                               year=row["year"] if isinstance(row["year"], int) else None,
                               journal=row["journal"] or "", authors=_list(row["authors"]),
                               abstract=row["abstract"] or "", starred=bool(row["starred"]),
                               keywords=_list(row["keywords"]), terms=_list(row["subjects"]), note=notes.get(key, ""),
                               revision=hashlib.sha256(json.dumps(tuple(row)).encode()).hexdigest(),
                               collections=[], fulltext="", pdfs=[])
            paths[key] = [row["file_path"]] if row["file_path"] else []
        folders = {r[0]: (r[1], r[2]) for r in db.execute("SELECT id,name,parent_id FROM collections")}
        for key, folder in db.execute("SELECT item_id,collection_id FROM item_collections ORDER BY collection_id"):
            if key not in papers:
                continue
            seen, names = set(), []
            while folder in folders and folder not in seen:
                seen.add(folder)
                name, folder = folders[folder]
                names.insert(0, name)
            if names:
                papers[key]["collections"].append(" / ".join(names))
        for key, tag in db.execute("""SELECT item_id,name FROM item_tags JOIN tags ON tags.id=tag_id
                                      ORDER BY tag_id"""):
            if key in papers:
                papers[key]["terms"].append(tag)
        for key, path in db.execute("SELECT item_id,path FROM attachments WHERE kind='file' AND path IS NOT NULL ORDER BY id"):
            if key in papers:
                paths[key].append(path)
        if include_text:
            total = 0
            for key, content in db.execute("""SELECT f.item_id, f.content FROM fulltext_fts f
                    JOIN attachments a ON a.id=f.attachment_id AND a.item_id=f.item_id
                    JOIN items i ON i.id=a.item_id WHERE i.deleted_at IS NULL AND a.kind='file'
                    ORDER BY a.id"""):
                if key in papers and content:
                    total += len(content)
                    if total > MAX_BYTES:
                        raise SyncError("Library too large. Turn off indexed text and retry.")
                    papers[key]["fulltext"] += content + "\n"
        for paper in papers.values():
            paper["terms"] = list(dict.fromkeys(paper["terms"]))
            paper["revision"] = hashlib.sha256(json.dumps([paper["revision"], paper["collections"],
                                                          paper["terms"], paper["note"]]).encode()).hexdigest()
    return papers, paths


class Folder:
    def __init__(self, state):
        root = Path(state["destination"])
        if not root.is_dir():
            raise SyncError("Waiting for your Google Drive folder. Check Drive for desktop.")
        self.folder = root / state["folder"]
        if self.folder.is_symlink() or self.folder.resolve().parent != root:
            raise SyncError("The web library folder must be directly inside your private My Drive.")
        if not state.get("initialized"):
            self.folder.mkdir(exist_ok=False)
            state["initialized"] = True
            _save(state)
        if not self.folder.is_dir():
            raise SyncError("Web folder missing. Check Drive or pause and set up a new destination.")

    def inbox(self, state, done):
        # The local picker writes into the web folder. Drive for desktop
        # receives uploads in the app-created sibling folder at My Drive root.
        for parent in (self.folder, self.folder.parent / state["inbox"]):
            if not parent.is_dir() or parent.is_symlink() or parent.resolve().parent != self.folder.parent:
                continue
            for path in sorted(parent.glob("rh-edit-*.json")):
                match = web_edits.EDIT_NAME.fullmatch(path.name)
                if match and match[1] not in done and path.is_file() and not path.is_symlink():
                    with path.open("rb") as f:
                        yield match[1], f.read(web_edits.MAX_EDIT + 1)

    def pdf(self, path, name, size):
        target = self.folder / name
        if not target.is_file() or target.stat().st_size != size:
            with path.open("rb") as source:
                _atomic(target, source)

    def commit(self, payload, state):
        target = self.folder / MANIFEST
        digest = hashlib.sha256(payload).hexdigest()
        if not target.is_file() or target.stat().st_size != len(payload) or state.get("digest") != digest:
            _atomic(target, io.BytesIO(payload))
        state["digest"] = digest


def _private(file):
    if not file.get("ownedByMe") or file.get("shared", True) or file.get("trashed", False):
        raise SyncError("The Drive destination must be private, owned by you and outside Trash.")
    return file


class DriveAPI:
    def __init__(self, state):
        service = gdrive._service()
        account = service.about().get(fields="user(permissionId)").execute()["user"]["permissionId"]
        if state.get("account", account) != account:
            raise SyncError("Google account changed. Pause sync before choosing a new destination.")
        self.files = service.files()
        fields = "id,ownedByMe,shared,trashed"
        if not state.get("folder_id"):
            body = {"name": state["folder"], "mimeType": "application/vnd.google-apps.folder"}
            folder = _private(self.files.create(body=body, fields=fields).execute())
            state.update(folder_id=folder["id"], account=account)
            _save(state)
        self.parent = state["folder_id"]
        _private(self.files.get(fileId=self.parent, fields=fields).execute())
        self.entries = {}
        token = None
        while True:
            result = self.files.list(q=f"'{self.parent}' in parents and trashed=false", spaces="drive",
                                     fields="nextPageToken,files(id,name,md5Checksum,ownedByMe,shared,size)",
                                     pageSize=1000, pageToken=token).execute()
            for item in result.get("files", []):
                if item["name"] in self.entries:
                    raise SyncError("Duplicate files in the web folder. Remove duplicates and retry.")
                self.entries[item["name"]] = _private(item)
            token = result.get("nextPageToken")
            if not token:
                break

    def inbox(self, state, done):
        for name, file in self.entries.items():
            match = web_edits.EDIT_NAME.fullmatch(name)
            if match and match[1] not in done:
                if int(file["size"]) > web_edits.MAX_EDIT:
                    yield match[1], b""
                else:
                    yield match[1], self.files.get_media(fileId=file["id"]).execute()

    def pdf(self, path, name, size):
        from googleapiclient.http import MediaFileUpload

        if name in self.entries:
            if int(self.entries[name]["size"]) != size:
                raise SyncError("A web PDF copy has changed. Remove it from the web folder and retry.")
            return
        media = MediaFileUpload(str(path), mimetype="application/pdf", resumable=True)
        self.entries[name] = self.files.create(body={"name": name, "parents": [self.parent]},
                                               media_body=media, fields="id,size").execute()

    def commit(self, payload, state):
        from googleapiclient.http import MediaIoBaseUpload

        item = self.entries.get(MANIFEST)
        media = MediaIoBaseUpload(io.BytesIO(payload), mimetype="application/gzip", resumable=True)
        if not item:
            created = self.files.create(body={"name": MANIFEST, "parents": [self.parent]},
                                        media_body=media, fields="id,md5Checksum").execute()
            self.entries[MANIFEST] = created
        elif item.get("md5Checksum") != hashlib.md5(payload, usedforsecurity=False).hexdigest():
            self.files.update(fileId=item["id"], media_body=media).execute()


def _pdf(path, cache):
    # The catalog can contain links and many kinds of non-paper attachments.
    if not path.is_absolute() or path.suffix.lower() != ".pdf" or path.is_symlink() or not path.is_file():
        return None
    stat = path.stat()
    key = hashlib.sha256(os.fsencode(path)).hexdigest()
    stamp = [stat.st_mtime_ns, stat.st_size]
    old = cache.get(key, {})
    if old.get("stamp") != stamp or not re.fullmatch(r"[a-f0-9]{64}\.pdf", old.get("name", "")):
        with path.open("rb") as f:
            if f.read(5) != b"%PDF-":
                return None
            f.seek(0)
            digest = hashlib.sha256()
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                digest.update(chunk)
        cache[key] = {"stamp": stamp, "name": digest.hexdigest() + ".pdf"}
    return cache[key]["name"], stat.st_size


def _check(state):
    if _cancel.is_set() or _destination() != state["destination"]:
        raise SyncError("Drive settings changed or sync was paused. Check the destination before resuming.")


def _snapshot(target, state, papers, receipts, *, preparing=False):
    data = {"format": 1, "papers": list(papers.values()), "sync": {
        "key": state["key"], "inbox": state["inbox"], "pdfs": state["pdfs"], "text": state["text"],
        "mode": "api" if state["destination"] == "api" else "folder",
        "pdfsPending": preparing, "receipts": receipts}}
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    if len(payload) > MAX_BYTES:
        raise SyncError("Library exceeds 128 MiB. Turn off indexed text and retry.")
    compressed = gzip.compress(payload, compresslevel=4, mtime=0)
    _check(state)
    target.commit(compressed, state)
    state.update(count=len(papers), preparing=preparing, error="",
                 checked=datetime.now(timezone.utc).isoformat(timespec="seconds"))


def _publish(state, on_change):
    global _progress
    _check(state)
    if not re.fullmatch(r"ReviewHunter Web [0-9a-f]{12}", state.get("folder", "")) or not re.fullmatch(
            r"ReviewHunter Inbox [0-9a-f]{12}", state.get("inbox", "")):
        raise SyncError("Invalid web destination. Pause and enable sync again.")
    _progress = "Checking web edits…"
    web_edits.setup()
    target = DriveAPI(state) if state["destination"] == "api" else Folder(state)
    done = web_edits.receipts(state["folder"])
    state["invalid"] = 0
    for batch, raw in target.inbox(state, done):
        _check(state)
        if not web_edits.receive(state, batch, raw, lambda: _library(False)[0]):
            state["invalid"] += 1
    receipts = web_edits.receipts(state["folder"])
    if on_change and done != receipts:
        on_change({"conflicts": sum(v == "conflict" for k, v in receipts.items() if k not in done)})
    _progress = "Reading papers…"
    papers, paths = _library(state["text"])
    copies, missing = set(), 0
    if state["pdfs"]:
        if not state.get("checked") and any(paths.values()):
            # Make the library discoverable even if a PDF upload fails. Later
            # runs keep the previous complete snapshot until the next is ready.
            _progress = "Sending papers and Insights…"
            _snapshot(target, state, papers, receipts, preparing=True)
            state.update(copies=0, missing=0)
            _save(state)
        for index, (key, files) in enumerate(paths.items(), 1):
            _progress = f"Checking PDFs · {index} of {len(paths)} papers"
            for filename in dict.fromkeys(files):
                path = Path(filename)
                if path.suffix.lower() != ".pdf":
                    continue
                try:
                    info = _pdf(path, state.setdefault("cache", {}))
                except OSError:
                    info = None
                if not info:
                    missing += 1
                    continue
                name, size = info
                if name not in copies:
                    if _cancel.is_set():
                        raise SyncError("Sync paused.")
                    target.pdf(path, name, size)
                    copies.add(name)
                if name not in papers[key]["pdfs"]:
                    papers[key]["pdfs"].append(name)
    _progress = "Updating web library…"
    _snapshot(target, state, papers, receipts)
    state.update(copies=len(copies), missing=missing)


def _run(state, on_change):
    global _progress
    try:
        _publish(state, on_change)
    except SyncError as e:
        state["error"] = str(e)
    except Exception:
        # Never pass OAuth errors, URLs or local paths through the UI.
        state["error"] = "Could not update the web library. Check Drive access, disk space and your connection."
    finally:
        try:
            if _cancel.is_set():
                state.update(enabled=False, error="")
            _save(state)
        finally:
            _progress = ""
            _lock.release()


def start(*, enable=False, pdfs=True, text=True, on_change=None):
    """Start at most one publisher across HTTP requests and scheduler ticks."""
    if not _lock.acquire(blocking=False):
        return status()
    try:
        state = _read()
        if enable:
            destination = _destination()
            if not destination:
                raise ValueError("Set up Google Drive first.")
            if destination != state.get("destination") or state.get("reset"):
                state = {"destination": destination, "folder": "ReviewHunter Web " + uuid.uuid4().hex[:12]}
            state.setdefault("key", secrets.token_hex(32))
            state.setdefault("inbox", "ReviewHunter Inbox " + uuid.uuid4().hex[:12])
            state.update(enabled=True, pdfs=pdfs, text=text, error="")
            _save(state)
        if state.get("enabled"):
            _cancel.clear()
            threading.Thread(target=_run, args=(state, on_change), name="web-sync", daemon=True).start()
        else:
            _lock.release()
    except Exception:
        _lock.release()
        raise
    return status()


def pause(*, reset=False):
    _cancel.set()
    with _lock:
        state = _read()
        if state:
            state.update(enabled=False, error="")
            if reset:
                state["reset"] = True
            _save(state)
    return status()


def scheduler_loop(stop, interval_s=120, on_change=None):
    while not stop.wait(interval_s):
        try:
            if _read().get("enabled"):
                start(on_change=on_change)
        except Exception:
            logging.getLogger(__name__).warning("Could not start web sync. Retrying next interval.")
