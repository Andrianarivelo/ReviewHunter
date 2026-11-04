"""Find the works a document cites: DOIs anywhere in it, plus bibliography entries.

This is the "reference document" reader used by bulk import. It turns a PDF,
Word (.docx) or plain-text document that *talks about* papers (a reading list,
a report, a review, a syllabus) into lookup proposals, one per cited work. The
document itself is never added to the library.

Evidence sources, in decreasing order of reliability:

1. Hyperlink targets (PDF link annotations, Word hyperlink relationships and
   HYPERLINK / citation-manager field codes). They are machine-written and exact.
2. DOIs printed in the text, after repairing the usual PDF extraction damage:
   prefixes split by spaces ("10. 1109/...") and suffixes wrapped at a hyphen
   at the end of a line ("10.1038/s41586-" + newline + "022-04434-5").
3. Optional: numbered or author-led entries under a bibliography heading that
   carry a year but no DOI. They become citation queries, which the importer
   resolves only on a unique exact title match corroborated by year and first
   author (see ``bulk_import._citation_matches``), never on a first search hit.

Every parser here is offline and bounded. It reads bytes it is given and never
opens the library, writes files or performs network requests.
"""
from __future__ import annotations

import io
import re
import unicodedata
import zipfile
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree

from . import bulk_sources, identifiers

# ----------------------------------------------------------------------------- limits
MAX_PDF_PAGES = 600              # a long thesis fits; a 5,000-page dump does not
MAX_TEXT_CHARACTERS = 8_000_000  # extracted text bound across a whole document
MAX_CITATION_CHARACTERS = 1_200  # one bibliography entry longer than this is a parsing error
MIN_CITATION_WORDS = 6           # shorter fragments are headings or page furniture
MIN_NUMBERED_RUN = 5             # consecutive numbered entries that form a heading-less reference list
MIN_RUN_CITATION_SHARE = 0.6     # share of a run's entries that must look like citations
REPEATED_LINE_PAGES = 3          # a line on >= 3 pages is a running header or footer
SUPPORTED_SUFFIXES = {".pdf", ".docx", ".txt"}

# ----------------------------------------------------------------------------- patterns
# Invisible or look-alike characters that PDF and Word producers put inside DOIs.
_INVISIBLE = dict.fromkeys(map(ord, "­​‌‍⁠﻿"), None)
_DASHES = {ord(c): "-" for c in "‐‑‒–−"}
# A DOI that ends a line on a hyphen, slash or underscore is unfinished: the
# suffix continues on the next line. A trailing period is left alone because
# it usually ends a sentence.
_WRAPPED_DOI = re.compile(r"(\b10\.\d{4,9}/[^\s<>\"]*[-/_])[ \t]*\r?\n[ \t]*(?=[\w(])")
# Bibliography headings in English, French, German, Spanish, Italian and Portuguese.
_REFERENCE_HEADING = re.compile(
    r"^\s*(?:\d{1,2}\.?\s*|[ivx]{1,4}\.\s*)?(?:references?(?:\s+list|\s+cited)?|bibliograph(?:y|ie|ies)|"
    r"r[eé]f[eé]rences(?:\s+bibliographiques)?|literature\s+cited|works\s+cited|cited\s+literature|"
    r"literatur(?:verzeichnis)?|bibliograf[ií]a|referencias(?:\s+bibliogr[aá]ficas)?|riferimenti(?:\s+bibliografici)?|"
    r"refer[eê]ncias(?:\s+bibliogr[aá]ficas)?)\b[^\n]{0,60}$", re.I)
# Headings that close a bibliography.
_SECTION_END = re.compile(
    r"^\s*(?:appendix|appendices|annexe?s?|supplementary|supporting information|acknowledg|remerciements|"
    r"figure legends|figure captions|tables?\s*$|author contributions|competing interests|conflicts? of interest)\b", re.I)
_ENTRY_NUMBER = re.compile(r"^\s*(?:\[\d{1,4}\]|\(\d{1,4}\)|\d{1,4}[.)])\s+")
# "Smith, J." / "Smith J," / "van der Berg, A.-M." / "O'Neil JP." at the start of a line.
_AUTHOR_START = re.compile(r"^\s*(?:[A-Z][a-z]{0,3}\s+){0,2}[A-ZÀ-Þ][\w'’\-]+,?\s+(?:[A-Z]\.?[\s\-]?){1,3}[,.(]", re.U)
_YEAR = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
_NOTHING_FOUND = "No usable publications found. Supply DOIs, titles, or structured references."
_PAGE_NUMBER = re.compile(r"^\s*(?:page\s*)?\d{1,4}(?:\s*(?:/|of|sur)\s*\d{1,4})?\s*$", re.I)


# ----------------------------------------------------------------------------- helpers
def _normalize(text: str) -> str:
    """Make text DOI-friendly: NFKC, no soft hyphens or zero-width marks, ASCII dashes."""
    text = unicodedata.normalize("NFKC", text or "").translate(_INVISIBLE).translate(_DASHES)
    text = identifiers.repair_broken_dois(text)
    return _WRAPPED_DOI.sub(r"\1", text)


def _doi_spans(text: str) -> list[tuple[str, int]]:
    """Every cleaned DOI in ``text`` with its character offset (duplicates kept)."""
    found = []
    for match in bulk_sources._DOI.finditer(text):
        cleaned = bulk_sources._dois(match.group())
        if cleaned:
            found.append((cleaned[0], match.start()))
    return found


def _link_dois(target: str) -> list[str]:
    """DOIs inside a hyperlink target, including percent-encoded ``10.1038%2Fxyz``."""
    decoded = unquote(unquote(target or ""))
    return bulk_sources._dois(_normalize(decoded))


def _reconcile(text_doi: str, link_dois: set[str]) -> str:
    """Prefer an exact link DOI when the printed one was glued to, or cut from, it.

    PDF text extraction can append the next word to a DOI ("...adp7520.Note")
    or lose the end of a wrapped suffix. The link annotation carries the exact
    identifier, so a printed DOI that extends or truncates a link DOI is
    replaced by it. Only prefix relations are used, never fuzzy similarity.
    """
    if text_doi in link_dois:
        return text_doi
    for link in link_dois:
        longer, shorter = (text_doi, link) if len(text_doi) > len(link) else (link, text_doi)
        if longer.startswith(shorter) and len(shorter) >= len(shorter.split("/")[0]) + 4:
            extra = longer[len(shorter):]
            if extra[:1] in ".-_" or extra[:1].isalpha():
                return link
    return text_doi


def _strip_page_furniture(pages: list[str]) -> list[list[str]]:
    """Drop running headers, footers and page numbers before reading entries."""
    page_lines = [[line.rstrip() for line in page.splitlines()] for page in pages]
    counts: dict[str, int] = {}
    for lines in page_lines:
        for key in {line.strip().casefold() for line in lines if line.strip()}:
            counts[key] = counts.get(key, 0) + 1
    repeated = {key for key, count in counts.items()
                if count >= REPEATED_LINE_PAGES and len(pages) >= REPEATED_LINE_PAGES}
    return [[line for line in lines
             if line.strip().casefold() not in repeated and not _PAGE_NUMBER.match(line)]
            for lines in page_lines]


def _bibliography_entries(pages: list[str], paragraph_entries: bool = False) -> list[tuple[str, int]]:
    """Split bibliography sections into single entries: (entry text, page number).

    Entries start at a number marker ("12.", "[12]", "(12)") when the section
    is numbered, otherwise at a line that begins with an author name and
    follows a line ending a previous entry. With ``paragraph_entries`` (Word),
    every line is a real paragraph and therefore its own entry: nothing that
    follows the list (footnotes, field placeholders) can be glued onto it.
    Text outside any bibliography heading is never read here, so ordinary
    prose cannot become a query.
    """
    entries: list[tuple[str, int]] = []
    inside = False
    numbered = False
    current: list[str] = []
    start_page = 1

    def flush() -> None:
        if current:
            entries.append((" ".join(current), start_page))
            current.clear()

    for page_number, lines in enumerate(_strip_page_furniture(pages), 1):
        for index, line in enumerate(lines):
            stripped = line.strip()
            if not stripped:
                if inside and not numbered:
                    flush()
                continue
            if len(stripped) <= 90 and _REFERENCE_HEADING.match(stripped):
                flush()
                inside = True
                # Look ahead: a numbered list announces itself in its first lines.
                window = [l for l in lines[index + 1:index + 8] if l.strip()]
                numbered = sum(bool(_ENTRY_NUMBER.match(l)) for l in window) >= 2
                continue
            if not inside:
                continue
            if len(stripped) <= 60 and _SECTION_END.match(stripped):
                flush()
                inside = False
                continue
            marker = _ENTRY_NUMBER.match(line)
            if paragraph_entries:
                starts = True
            elif numbered:
                starts = bool(marker)
            else:
                previous = current[-1] if current else ""
                starts = not current or (bool(_AUTHOR_START.match(line))
                                         and (previous.rstrip().endswith((".", ")")) or bool(_doi_spans(previous))))
            if starts:
                flush()
                start_page = page_number
                current.append(line[marker.end():].strip() if marker else stripped)
            else:
                # De-hyphenate words broken at the line end ("neuro-" + "science").
                if current and current[-1].endswith("-") and stripped[:1].islower():
                    current[-1] = current[-1][:-1] + stripped
                else:
                    current.append(stripped)
    flush()
    return entries


_RUN_NUMBER = re.compile(r"^\s*(?:\[(\d{1,4})\]|(\d{1,4})\.)\s+(?=\S)")


def _numbered_runs(pages: list[str]) -> list[tuple[str, int]]:
    """Reference lists without a heading: consecutively numbered citation-like entries.

    Nature-family articles, for example, start their main reference list
    right after the last paragraph, with no "References" heading. A run is a
    sequence of lines numbered n, n+1, n+2, ... (continuation lines between
    them are joined). It counts as a bibliography only when it has at least
    ``MIN_NUMBERED_RUN`` entries and most of them look like citations, which
    keeps ordinary numbered lists (methods steps, figure panels) out.
    """
    runs, current, entry, expected = [], [], None, None
    start_page = 1

    def close_entry() -> None:
        nonlocal entry
        if entry is not None:
            current.append((" ".join(entry[0]), entry[1]))
            entry = None

    def close_run() -> None:
        nonlocal current, expected
        close_entry()
        citation_like = sum(_looks_like_citation(text) for text, _ in current)
        if len(current) >= MIN_NUMBERED_RUN and citation_like >= MIN_RUN_CITATION_SHARE * len(current):
            runs.extend(current)
        current, expected = [], None

    for page_number, lines in enumerate(_strip_page_furniture(pages), 1):
        for line in lines:
            stripped = line.strip()
            if not stripped:
                continue
            match = _RUN_NUMBER.match(line)
            number = int(match.group(1) or match.group(2)) if match else None
            if number is not None and (expected is None or number == expected):
                close_entry()
                entry = ([line[match.end():].strip()], page_number)
                expected = number + 1
            elif number is not None and current and number == 1:
                close_run()  # a new list restarts at 1
                entry = ([line[match.end():].strip()], page_number)
                expected = 2
            elif entry is not None:
                if entry[0] and entry[0][-1].endswith("-") and stripped[:1].islower():
                    entry[0][-1] = entry[0][-1][:-1] + stripped
                else:
                    entry[0].append(stripped)
                # A runaway entry means the list ended without a marker.
                if sum(map(len, entry[0])) > MAX_CITATION_CHARACTERS:
                    close_run()
    close_run()
    return runs


def _looks_like_citation(text: str) -> bool:
    """A bibliography entry has a year, enough words and a reasonable length."""
    words = re.findall(r"[^\W\d_]{2,}", text)
    return (len(words) >= MIN_CITATION_WORDS and bool(_YEAR.search(text))
            and 30 <= len(text) <= MAX_CITATION_CHARACTERS)


# ----------------------------------------------------------------------------- core
def detect_in_pages(pages: list[str], links: list[tuple[str, int]] | None = None, *,
                    include_citations: bool = True, label: str = "Document",
                    paragraph_entries: bool = False) -> dict:
    """Turn page texts and hyperlink targets into bulk-import proposals.

    ``pages`` are the document's text blocks (PDF pages, or a single block for
    Word and text files). ``links`` are (target, page number) pairs. The result
    has the same shape as ``bulk_sources.parse_bulk_source``: entries, warnings,
    errors and format, plus ``stats`` for the import report.
    """
    result = bulk_sources._result("document")
    pages = [_normalize(page) for page in pages]
    if sum(map(len, pages)) > MAX_TEXT_CHARACTERS:
        result["errors"].append("Document text exceeds the 8 million character limit; split the document.")
        return bulk_sources._finish(result)

    link_hits: list[tuple[str, int]] = []
    for target, page in links or []:
        link_hits.extend((doi, page) for doi in _link_dois(target))
    link_set = {doi for doi, _ in link_hits}

    ordered: dict[str, dict] = {}  # DOI -> {page, how}; insertion order = reading order

    def remember(doi: str, page: int, how: str) -> None:
        record = ordered.setdefault(doi, {"page": page, "how": set()})
        record["how"].add(how)

    for page_number, text in enumerate(pages, 1):
        for doi, _ in _doi_spans(text):
            remember(_reconcile(doi, link_set), page_number, "text")
    for doi, page in link_hits:
        remember(doi, page, "link")

    for doi, record in ordered.items():
        where = f"page {record['page']}" if len(pages) > 1 else "text"
        how = "DOI in text and link" if record["how"] == {"text", "link"} else (
            "DOI in a link only" if record["how"] == {"link"} else "DOI in text")
        bulk_sources._add(result, doi, {"doi": doi}, f"{label} {where} ({how})")

    citations = 0
    if include_citations:
        seen: set[str] = set()
        candidates = _bibliography_entries(pages, paragraph_entries)
        if not paragraph_entries:
            candidates += _numbered_runs(pages)
        for entry, page in candidates:
            key = re.sub(r"\W+", " ", entry.casefold())[:80]
            if key in seen:
                continue  # the same entry seen under a heading and as a numbered run
            seen.add(key)
            if _doi_spans(entry) or not _looks_like_citation(entry):
                continue  # DOI entries are already counted; fragments are not citations
            citations += 1
            where = f"page {page}" if len(pages) > 1 else "text"
            bulk_sources._add(result, entry, {}, f"{label} {where} (bibliography entry without DOI)")

    in_text = sum("text" in r["how"] for r in ordered.values())
    link_only = sum(r["how"] == {"link"} for r in ordered.values())
    result["stats"] = {"dois": len(ordered), "dois_in_text": in_text, "dois_link_only": link_only,
                       "citations_without_doi": citations, "pages": len(pages)}
    summary = (f"{len(ordered)} DOI{'s' if len(ordered) != 1 else ''} detected "
               f"({in_text} printed, {link_only} only in links)")
    if include_citations:
        summary += f", {citations} bibliography entr{'ies' if citations != 1 else 'y'} without a DOI"
    result["warnings"].insert(0, summary + ".")
    if not any(pages) or not any(p.strip() for p in pages):
        result["warnings"].append("No text layer was found. Scanned documents need OCR before references can be detected.")
    return bulk_sources._finish(result)


def _pdf_pages(data: bytes, result_warnings: list[str]) -> tuple[list[str], list[tuple[str, int]]]:
    """Extract page texts and link targets from a PDF, page by page, fault-tolerant."""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception as exc:  # wrong password or unsupported cipher
            raise ValueError("The PDF is password protected; open it, remove the password and retry.") from exc
    count = len(reader.pages)
    if count > MAX_PDF_PAGES:
        raise ValueError(f"The PDF has {count} pages; reference detection reads at most {MAX_PDF_PAGES}.")
    pages, links, failed = [], [], []
    for number, page in enumerate(reader.pages, 1):
        try:
            pages.append(page.extract_text() or "")
        except Exception:
            pages.append("")
            failed.append(number)
        try:
            for annotation in page.get("/Annots") or []:
                annotation = annotation.get_object()
                action = annotation.get("/A") or {}
                action = action.get_object() if hasattr(action, "get_object") else action
                uri = action.get("/URI") if hasattr(action, "get") else None
                if uri:
                    links.append((str(uri), number))
        except Exception:
            failed.append(number)
    if failed:
        result_warnings.append(f"Text or links could not be read on page(s) {', '.join(map(str, sorted(set(failed))))}.")
    return pages, links


_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_FIELD_URL = re.compile(r'HYPERLINK\s+"([^"]+)"', re.I)


def _docx_text_and_links(data: bytes, result_warnings: list[str]) -> tuple[list[str], list[tuple[str, int]]]:
    """Read the body, footnotes and endnotes of a .docx with their hyperlinks.

    Citation-manager fields (Zotero, Mendeley, EndNote) keep each cited item's
    DOI in the field instruction text, so ``w:instrText`` is read as well.
    The archive is validated with the same bounds as the list importer.
    """
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        bulk_sources._check_docx_archive(archive)
        names = set(archive.namelist())
        parts = ["word/document.xml"] + sorted(n for n in names if re.fullmatch(r"word/(?:footnotes|endnotes)\.xml", n))
        blocks, links = [], []
        for part in parts:
            with archive.open(part) as stream:
                xml = stream.read(bulk_sources.MAX_XML_BYTES + 1)
            if len(xml) > bulk_sources.MAX_XML_BYTES:
                raise ValueError(f"DOCX {part} exceeds the 4 MB limit.")
            decoded = bulk_sources._decode(xml)
            if re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", decoded, re.I):
                raise ValueError("DOCX XML declarations with entities or a DTD are unsupported.")
            root = ElementTree.fromstring(decoded)
            for paragraph in root.iter(_W + "p"):
                text, instructions = [], []
                for node in paragraph.iter():
                    if node.tag == _W + "t":
                        text.append(node.text or "")
                    elif node.tag in (_W + "tab", _W + "br"):
                        text.append(" ")
                    elif node.tag == _W + "instrText":
                        instructions.append(node.text or "")
                line = "".join(text).strip()
                if line:
                    blocks.append(line)
                field = "".join(instructions)
                links.extend((url, 1) for url in _FIELD_URL.findall(field))
                if field and not _FIELD_URL.search(field):
                    # Citation-manager JSON: keep only its DOIs, not its prose.
                    links.extend((doi, 1) for doi in bulk_sources._dois(_normalize(field)))
            rels_name = part.replace("word/", "word/_rels/") + ".rels"
            if rels_name in names:
                with archive.open(rels_name) as stream:
                    rels = ElementTree.fromstring(bulk_sources._decode(stream.read(bulk_sources.MAX_XML_BYTES)))
                for rel in rels.iter(_REL + "Relationship"):
                    if rel.get("Type", "").endswith("/hyperlink") and rel.get("Target"):
                        links.append((rel.get("Target"), 1))
    if any(re.match(r"word/(?:header|footer)\d*\.xml$", n) for n in names):
        result_warnings.append("Headers and footers are not searched for references.")
    return ["\n".join(blocks)], links


def detect_references(*, filename: str, data: bytes, include_citations: bool = True) -> dict:
    """Detect cited works in one PDF, Word (.docx) or text file."""
    result = bulk_sources._result("document")
    suffix = Path(filename).suffix.lower()
    label = Path(filename).name or "Document"
    warnings: list[str] = []
    try:
        if suffix == ".doc":
            raise ValueError("Legacy Word .doc files are unsupported. Save the file as .docx and retry.")
        if suffix not in SUPPORTED_SUFFIXES:
            raise ValueError("Reference detection reads PDF, Word (.docx) and text files.")
        if suffix == ".pdf":
            if not data.startswith(b"%PDF"):
                raise ValueError("This file is not a PDF.")
            pages, links = _pdf_pages(data, warnings)
        elif suffix == ".docx":
            pages, links = _docx_text_and_links(data, warnings)
        else:
            if len(data) > bulk_sources.MAX_FILE_BYTES:
                raise ValueError("Text files are limited to 10 MB.")
            pages, links = [bulk_sources._decode(data)], []
    except (ValueError, UnicodeError, zipfile.BadZipFile, ElementTree.ParseError, EOFError, KeyError) as exc:
        result["errors"].append(str(exc) or "The document could not be read.")
        return bulk_sources._finish(result)
    except Exception as exc:  # pypdf raises many private error types on damaged files
        result["errors"].append(f"The document could not be read: {exc}")
        return bulk_sources._finish(result)
    detected = detect_in_pages(pages, links, include_citations=include_citations, label="",
                               paragraph_entries=suffix == ".docx")
    detected["warnings"].extend(warnings)
    if not detected["entries"] and detected["errors"][:1] == [_NOTHING_FOUND]:
        # Replace the list importer's generic advice with a document-specific one.
        detected["errors"][0] = "No DOI or bibliography entry was found in this document."
    for entry in detected["entries"]:
        entry["source"] = entry["source"].strip()
    return detected
