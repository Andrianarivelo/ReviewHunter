"""Receive authenticated web changes, with a durable receipt per operation batch."""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import re
import sqlite3

from . import catalog, config, library
from .db import tx

EDIT_NAME = re.compile(r"rh-edit-([0-9a-f]{32})\.json")
MAX_EDIT = 32 * 1024 * 1024
FIELDS = {"title", "authors", "keywords", "year", "journal", "abstract", "doi", "starred", "collections", "note"}


def setup():
    with tx() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS web_receipts (
            batch TEXT PRIMARY KEY, library TEXT NOT NULL, result TEXT NOT NULL, review TEXT)""")
        db.execute("""CREATE TABLE IF NOT EXISTS web_notes (
            item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
            note_id INTEGER UNIQUE NOT NULL REFERENCES notes(id) ON DELETE CASCADE)""")


def receipts(folder):
    with tx() as db:
        return dict(db.execute("SELECT batch,result FROM web_receipts WHERE library=?", (folder,)))


def conflicts():
    with tx() as db:
        return [dict(row) for row in db.execute(
            "SELECT batch, review FROM web_receipts WHERE review IS NOT NULL ORDER BY rowid DESC LIMIT 10")]


def reviewed(batch):
    with tx() as db:
        db.execute("UPDATE web_receipts SET review=NULL WHERE batch=?", (batch,))


def notes(db):
    from bs4 import BeautifulSoup
    result = {}
    for key, raw in db.execute("""SELECT w.item_id,n.html FROM web_notes w JOIN notes n
                         ON n.id=w.note_id AND w.item_id=n.item_id WHERE n.deleted_at IS NULL"""):
        result[key] = BeautifulSoup(raw, "html.parser").get_text("\n").strip()
    return result


def _note(db, key, text):
    row = db.execute("""SELECT n.id FROM web_notes w JOIN notes n ON n.id=w.note_id
                        WHERE w.item_id=? AND n.item_id=? AND n.deleted_at IS NULL""", (key, key)).fetchone()
    markup = "<p>" + html.escape(text).replace("\n", "<br>") + "</p>"
    if row:
        if text:
            catalog.update_note(row[0], markup)
        else:
            catalog.delete_note(row[0])
    elif text:
        note = catalog.create_note(key, markup)
        db.execute("INSERT OR REPLACE INTO web_notes VALUES(?,?)", (key, note["id"]))


def _collections(db, key, names):
    db.execute("DELETE FROM item_collections WHERE item_id=?", (key,))
    for name in names:
        parent = None
        for part in name.split(" / "):
            folder, _ = library.find_or_create_collection(part, parent)
            parent = folder["id"]
        library.assign_to_collection(key, parent)


def _values(values):
    if not isinstance(values, dict) or set(values) - FIELDS:
        raise ValueError()
    for field, value in values.items():
        if field in {"authors", "collections", "keywords"}:
            if not isinstance(value, list) or len(value) > 2000 or any(
                    not isinstance(s, str) or not s.strip() or len(s) > 4096 for s in value):
                raise ValueError()
        elif field == "year":
            if value is not None and (type(value) is not int or not 1 <= value <= 9999):
                raise ValueError()
        elif field == "starred":
            if not isinstance(value, bool):
                raise ValueError()
        elif not isinstance(value, str) or len(value) > 1_000_000 or "\0" in value:
            raise ValueError()
    if not values.get("title", "ok").strip():
        raise ValueError()
    return values.copy()


class Conflict(ValueError):
    pass


def _apply(db, op, current, files, state):
    kind = op["action"]
    values = _values(op.get("values", {}))
    if kind == "add":
        if not values.get("title"):
            raise ValueError()
        if db.execute("""SELECT 1 FROM items WHERE title=? COLLATE NOCASE AND year IS ?""",
                      (values["title"], values.get("year"))).fetchone():
            raise Conflict("A paper with the same title and year already exists.")
        data = {k: v for k, v in values.items() if k not in ("collections", "note", "starred")}
        key = catalog.create_item(data, dedupe_doi=False)["id"]
        if values.get("starred"):
            catalog.patch_item(key, {"starred": True})
        if "pdf" in op:
            if not state["pdfs"]:
                raise Conflict("PDF sync is off.")
            content = base64.b64decode(op["pdf"], validate=True)
            if not content.startswith(b"%PDF-") or len(content) > 16 * 1024 * 1024:
                raise ValueError()
            files.append((key, content, op.get("text", "") if state["text"] else ""))
    elif kind in ("edit", "trash"):
        key = op["id"]
        if type(key) is not int or key not in current or current.pop(key)["revision"] != op["base"]:
            raise Conflict("The desktop copy changed or was removed before the web edit arrived.")
        if kind == "trash":
            catalog.trash_items([key])
            return
        patch = {k: v for k, v in values.items() if k not in ("collections", "note", "doi", "year")}
        fields = {}
        if "doi" in values:
            fields["DOI"] = values["doi"]
        if "year" in values:
            fields["date"] = str(values["year"] or "")
        if fields:
            patch["field_values"] = fields
        if patch:
            catalog.patch_item(key, patch)
    else:
        raise ValueError()
    if "collections" in values:
        _collections(db, key, values["collections"])
    if "note" in values:
        _note(db, key, values["note"])


def receive(state, batch, raw, read_current):
    """Authenticate before parsing operations. Never follow a path or URL in a change file."""
    if len(raw) > MAX_EDIT:
        return False
    try:
        envelope = json.loads(raw)
        payload = envelope["payload"].encode()
        digest = hmac.new(bytes.fromhex(state["key"]), payload, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(digest, envelope["mac"]):
            return False
        body = json.loads(payload)
        ops = body["changes"]
        if body["id"] != batch or not isinstance(ops, list) or not 1 <= len(ops) <= 100:
            return False
    except (ValueError, KeyError, TypeError, AttributeError):
        return False
    try:
        with tx(immediate=True) as db:
            if db.execute("SELECT 1 FROM web_receipts WHERE batch=?", (batch,)).fetchone():
                return True
            files = []
            current = read_current() if any(op["action"] != "add" for op in ops) else {}
            for op in ops:
                _apply(db, op, current, files, state)
            for i, (key, content, text) in enumerate(files):
                # Generated, immutable filenames let an interrupted transaction retry safely.
                path = config.papers_dir() / f"Web-{batch}-{i}.pdf"
                if not path.exists():
                    with path.open("xb") as f:
                        f.write(content)
                elif path.is_symlink() or path.read_bytes() != content:
                    raise Conflict("The PDF destination is occupied.")
                att = catalog.register_file(key, path)
                if text and isinstance(text, str):
                    db.execute("INSERT INTO fulltext_fts(content,attachment_id,item_id) VALUES(?,?,?)",
                               (text, att["id"], key))
                    db.execute("UPDATE attachments SET fulltext_indexed=1 WHERE id=?", (att["id"],))
            db.execute("INSERT INTO web_receipts VALUES(?,?,'ok',NULL)", (batch, state["folder"]))
    except (ValueError, KeyError, TypeError, AttributeError, sqlite3.IntegrityError) as e:
        reason = str(e) if isinstance(e, Conflict) else "Duplicate DOI or invalid fields. No changes were applied."
        review = [{k: op[k] for k in ("action", "id", "values") if k in op} for op in ops if isinstance(op, dict)]
        with tx() as db:
            db.execute("INSERT OR IGNORE INTO web_receipts VALUES(?,?,'conflict',?)",
                       (batch, state["folder"], reason + "\n" + json.dumps(review, ensure_ascii=False, indent=2)))
    return True
