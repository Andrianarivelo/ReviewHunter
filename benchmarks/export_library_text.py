"""Read-only export of a ReviewHunter library for Benchmark S (the `--private` input).

What it does
    Writes the text fields of every paper of a library to one JSON file:
    [{id, title, abstract, keywords, tags, authors, year, journal, collections}], most recently added first.
    `keywords` are the authors' keywords and the indexed subjects, exactly what the app gives the network.
    `tags` are your own tags: the app never shows them to the network, the benchmark only adds them to the
    answer key of panel A (labels hidden from every method).

Safety
    The database is opened in SQLite read-only mode (`mode=ro`): nothing in the library can change, and the
    app can stay open. The output holds your abstracts: keep it outside the repository and never commit it.
    Benchmark S writes numbers only for a private library (concepts appear as c1, c2, ...).

Usage (or from an IDE, after editing the parameters below)
    python benchmarks/export_library_text.py [<library.db>] [<output.json>]
    python benchmarks/benchmark_neural_insights.py measure --private <output.json>
"""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
from pathlib import Path

# ======================================================================================
# Parameters (edit here, or pass them on the command line)
# ======================================================================================
LIBRARY_DB = Path.home() / "ReviewHunter" / "library.db"                    # the library to read
OUTPUT_JSON = Path(tempfile.gettempdir()) / "reviewhunter_private_corpus.json"   # outside the repository
INCLUDE_TAGS = True                # write your own tags (extra labels for the answer key of panel A)


def listing(value: str | None) -> list[str]:
    """Decode a JSON list column into its non-empty strings; anything else counts as empty."""
    try:
        data = json.loads(value or "[]")
    except ValueError:
        return []
    return [entry for entry in data if isinstance(entry, str) and entry.strip()] if isinstance(data, list) else []


def export(database: Path, output: Path) -> None:
    """Read the library in read-only mode and write the export; prints counts only."""
    if not database.is_file():
        sys.exit(f"No library at {database}")
    connection = sqlite3.connect(f"file:{database.as_posix()}?mode=ro", uri=True)   # read-only: the library cannot change
    connection.row_factory = sqlite3.Row

    # Collections and tags of each paper (the collections are the second answer key of panel A).
    collections: dict[int, list[int]] = {}
    for row in connection.execute("SELECT item_id, collection_id FROM item_collections"):
        collections.setdefault(row["item_id"], []).append(row["collection_id"])
    tags: dict[int, list[str]] = {}
    if INCLUDE_TAGS:
        for row in connection.execute("SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id"):
            tags.setdefault(row["item_id"], []).append(row["name"])

    papers = []
    for row in connection.execute("SELECT id, title, abstract, keywords, subjects, authors, year, journal FROM items "
                                  "WHERE deleted_at IS NULL ORDER BY added_at DESC, id DESC"):
        papers.append({"id": row["id"], "title": row["title"] or "", "abstract": row["abstract"] or "",
                       "keywords": [*listing(row["keywords"]), *listing(row["subjects"])], "tags": tags.get(row["id"], []),
                       "authors": listing(row["authors"]), "year": row["year"], "journal": row["journal"] or "",
                       "collections": collections.get(row["id"], [])})
    connection.close()

    output.write_text(json.dumps(papers, ensure_ascii=False), encoding="utf-8")
    print(f"{len(papers)} papers, {sum(bool(p['abstract']) for p in papers)} with an abstract, "
          f"{sum(bool(p['keywords']) for p in papers)} with keywords, {sum(bool(p['tags']) for p in papers)} with tags, "
          f"{sum(bool(p['collections']) for p in papers)} in a collection, "
          f"{output.stat().st_size / 1e6:.1f} MB written to {output}")


if __name__ == "__main__":
    arguments = sys.argv[1:]
    export(Path(arguments[0]) if arguments else LIBRARY_DB, Path(arguments[1]) if len(arguments) > 1 else OUTPUT_JSON)
