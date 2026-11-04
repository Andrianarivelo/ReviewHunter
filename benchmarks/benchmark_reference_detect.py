"""Benchmark L: finding cited works inside PDF / Word documents, previous release vs current.

Question
    Given a document that *cites* papers (report, review, reading list), how many
    of the cited works does the bulk importer turn into lookups, and how many
    lookups are spurious (prose paragraphs, the document itself, wrong DOIs)?

Versions
    baseline  previous release checkout (``--baseline-root``, e.g. a git worktree of
              d0e6aec). It has no reference mode: a PDF is imported as one paper and
              a .docx becomes one lookup per paragraph.
    current   this checkout, ``parse_sources(..., detect_references=True)``.

Corpus
    1. Synthetic documents with exact ground truth (seeded): DOIs placed in prose
       under the presentations real producers create (clean, wrapped at a hyphen,
       split prefix, glued to the next word with an exact link, link only,
       percent-encoded link, citation-manager field, footnote), prose distractors
       (doses, p values, year ranges, version numbers, non-DOI URLs), and
       bibliography entries without a DOI (numbered and author-led).
    2. Optional real document (``REAL_PDF``) with the user's independent DOI list
       (``REAL_TRUTH_CSV``) as ground truth.

    CAVEAT: the detector was written while looking at both corpora, so absolute
    current-version scores are optimistic. The comparison measures the capability
    gap, not field accuracy on unseen documents.

Statistics
    Per-document recall, paired baseline vs current: Wilcoxon signed-rank test
    (zero differences dropped, Pratt variant not used) and exact sign test as an
    assumption-light check. Pooled recall / precision with Wilson 95% intervals.

Usage (repo root)
    .venv/Scripts/python.exe benchmarks/benchmark_reference_detect.py measure --baseline-root <old checkout>
    %USERPROFILE%/miniconda3/python.exe benchmarks/benchmark_reference_detect.py plot
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import random
import subprocess
import sys
import tempfile
from pathlib import Path

# ============================================================================ parameters
ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "benchmarks" / "results"
PREFIX = "L_reference_detect"
SEED = 11
N_PDF_DOCS = 20
N_DOCX_DOCS = 20
DOIS_PER_DOC = (4, 16)            # inclusive range of cited DOIs per document
CITATIONS_PER_DOC = (0, 6)        # bibliography entries without DOI
PROSE_PARAGRAPHS = (3, 8)
LINES_PER_PDF_PAGE = 45
REAL_PDF = Path.home() / "Downloads" / "top_30_neurosciences_2021_2026.pdf"
REAL_TRUTH_CSV = Path.home() / "Downloads" / "top_30_doi_neurosciences.csv"
PDF_PRESENTATIONS = ["clean", "hyphen_wrap", "spaced_prefix", "glued_with_link", "link_only", "percent_link"]
DOCX_PRESENTATIONS = ["clean", "spaced_prefix", "link_only", "percent_link", "zotero_field", "footnote"]
# Figure styling
FIG_SIZE = (12.0, 3.4)
COLORS = {"baseline": "#9aa4b2", "current": "#0e7490"}
BAR_WIDTH = 0.34
FONT_SIZE = 8


# ============================================================================ corpus
def _doi(rng: random.Random) -> str:
    """A realistic-looking synthetic DOI (not necessarily registered)."""
    kind = rng.randrange(5)
    if kind == 0:
        return f"10.1038/s41{rng.choice(['586', '593', '592'])}-0{rng.randint(20, 26)}-{rng.randint(10000, 99999)}-{rng.choice('xyzw')}"
    if kind == 1:
        return f"10.1016/j.{rng.choice(['neuron', 'cell', 'cub'])}.20{rng.randint(15, 26)}.{rng.randint(1, 12):02d}.{rng.randint(1, 40):03d}"
    if kind == 2:
        return f"10.1523/jneurosci.{rng.randint(1000, 2999)}-{rng.randint(15, 25)}.20{rng.randint(15, 26)}"
    if kind == 3:
        return f"10.1073/pnas.{rng.randint(1000000000, 2999999999)}"
    return f"10.7554/elife.{rng.randint(10000, 99999)}"


_WORDS = ("dopamine neurons striatum reward prediction error cerebellum social behaviour circuit "
          "plasticity cortex hippocampus learning signal population dynamics mice recordings").split()
_DISTRACTORS = ["at a dose of 10.5 mg/kg", "with p = 0.001", "in the 2019/2020 cohort", "using software version 10.2",
                "see https://example.org/page/10.html", "ratio 3/4 of cells", "Fig. 10.3 shows"]


def _sentence(rng):
    words = rng.sample(_WORDS, rng.randint(6, 11))
    if rng.random() < .5:
        words.insert(rng.randrange(len(words)), rng.choice(_DISTRACTORS))
    return " ".join(words).capitalize() + "."


def _citation(rng, number: int | None) -> str:
    surname = rng.choice(["Smith", "Garcia", "Nguyen", "Okafor", "Dubois", "Schmidt", "Rossi", "Tanaka"])
    year = rng.randint(1995, 2026)
    title = " ".join(rng.sample(_WORDS, rng.randint(6, 10))).capitalize()
    text = (f"{surname}, {rng.choice('ABCDJKLM')}. ({year}). {title}. "
            f"{rng.choice(['Neuron', 'Nature', 'eLife', 'J Neurosci'])}, {rng.randint(1, 120)}, {rng.randint(1, 900)}-{rng.randint(901, 1800)}.")
    return text


def _wrap(text: str, width: int = 95) -> list[str]:
    lines, current = [], ""
    for word in text.split():
        if current and len(current) + 1 + len(word) > width:
            lines.append(current)
            current = word
        else:
            current = f"{current} {word}".strip()
    return lines + ([current] if current else [])


def build_corpus(directory: Path) -> list[dict]:
    """Write the synthetic documents and return their ground truth."""
    sys.path.insert(0, str(ROOT / "tests"))
    from document_fixtures import make_docx, make_pdf, para

    rng = random.Random(SEED)
    manifest = []
    for index in range(N_PDF_DOCS + N_DOCX_DOCS):
        kind = "pdf" if index < N_PDF_DOCS else "docx"
        presentations = PDF_PRESENTATIONS if kind == "pdf" else DOCX_PRESENTATIONS
        cited = []
        while len(cited) < rng.randint(*DOIS_PER_DOC):
            doi = _doi(rng)
            if doi not in (c["doi"] for c in cited):
                how = rng.choice(presentations)
                if how == "hyphen_wrap" and "-" not in doi:
                    how = "clean"
                cited.append({"doi": doi, "presentation": how})
        numbered = rng.random() < .5
        citations = [_citation(rng, i) for i in range(rng.randint(*CITATIONS_PER_DOC))]
        lines, links, paragraphs, rels, footnotes, fields = [], {}, [], [], [], []
        prose = [" ".join(_sentence(rng) for _ in range(rng.randint(2, 4))) for _ in range(rng.randint(*PROSE_PARAGRAPHS))]
        for i, block in enumerate(prose):
            lines += _wrap(block) + [""]
            paragraphs.append(para(block))
            for c in cited[i::len(prose)]:
                doi, how = c["doi"], c["presentation"]
                page = len(lines) // LINES_PER_PDF_PAGE
                if how == "clean":
                    lines.append(f"As shown previously (doi: {doi}).")
                    paragraphs.append(para(f"As shown previously (https://doi.org/{doi})."))
                elif how == "hyphen_wrap":
                    cut = doi.rindex("-") + 1
                    lines += [f"The original study is available at DOI {doi[:cut]}", f"{doi[cut:]} for details."]
                elif how == "spaced_prefix":
                    broken = doi.replace("10.", "10. ", 1)
                    lines.append(f"See DOI {broken} here.")
                    paragraphs.append(para(f"See DOI {broken} here."))
                elif how == "glued_with_link":
                    lines.append(f"Reference DOI: {doi}.Note that this result is debated.")
                    links.setdefault(page, []).append(f"https://doi.org/{doi}")
                elif how == "link_only":
                    lines.append("A related replication study (click here).")
                    links.setdefault(page, []).append(f"https://doi.org/{doi}")
                    paragraphs.append(para("A related replication study (click here)."))
                    rels.append(f"https://doi.org/{doi}")
                elif how == "percent_link":
                    lines.append("Further reading online.")
                    encoded = doi.replace("/", "%2F")
                    links.setdefault(page, []).append(f"https://doi.org/{encoded}")
                    paragraphs.append(para("Further reading online."))
                    rels.append(f"https://dx.doi.org/{encoded}")
                elif how == "zotero_field":
                    fields.append('<w:p><w:r><w:instrText>ADDIN ZOTERO_ITEM CSL_CITATION {"citationItems":[{"itemData":'
                                  f'{{"DOI":"{doi}","title":"t"}}}}]}}</w:instrText></w:r><w:r><w:t>(Author, 2024)</w:t></w:r></w:p>')
                elif how == "footnote":
                    footnotes.append(para(f"Source: doi:{doi}"))
        if citations:
            lines += ["", "References"]
            paragraphs.append(para("References"))
            for n, text in enumerate(citations, 1):
                shown = f"{n}. {text}" if numbered else text
                lines += _wrap(shown)
                paragraphs.append(para(shown))
        name = f"doc{index:02d}.{kind}"
        path = directory / name
        if kind == "pdf":
            pages = [lines[i:i + LINES_PER_PDF_PAGE] for i in range(0, len(lines), LINES_PER_PDF_PAGE)] or [[]]
            path.write_bytes(make_pdf(pages, links))
        else:
            path.write_bytes(make_docx("".join(paragraphs + fields), rels=rels, footnotes="".join(footnotes) or None))
        manifest.append({"name": name, "path": str(path), "kind": kind, "corpus": "synthetic",
                         "dois": cited, "citations": citations})
    if REAL_PDF.is_file() and REAL_TRUTH_CSV.is_file():
        truth = [line.strip().lower() for line in REAL_TRUTH_CSV.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
        manifest.append({"name": REAL_PDF.name, "path": str(REAL_PDF), "kind": "pdf", "corpus": "real",
                         "dois": [{"doi": d, "presentation": "real"} for d in truth], "citations": []})
    return manifest


# ============================================================================ worker (runs inside one code root)
WORKER = r'''
import json, sys
from pathlib import Path
root, mode, manifest, out = sys.argv[1:5]
sys.path.insert(0, root)
from doi_hunter_web import bulk_import
results = {}
for doc in json.load(open(manifest, encoding="utf-8")):
    path = Path(doc["path"])
    try:
        kwargs = {"detect_references": True} if mode == "current" else {}
        entries, warnings = bulk_import.parse_sources("", [(path, doc["name"])], **kwargs)
        results[doc["name"]] = {"entries": [{"query": e.get("query", ""), "doi": (e.get("metadata") or {}).get("doi"),
                                             "pdf": bool(e.get("pdf_path"))} for e in entries], "error": ""}
    except Exception as exc:
        results[doc["name"]] = {"entries": [], "error": str(exc)[:300]}
json.dump(results, open(out, "w", encoding="utf-8"))
'''


def run_version(code_root: Path, mode: str, manifest_path: Path, work: Path) -> dict:
    """Parse every document with one version, in its own interpreter (no module mixing)."""
    script, out = work / f"worker_{mode}.py", work / f"out_{mode}.json"
    script.write_text(WORKER, encoding="utf-8")
    subprocess.run([sys.executable, "-I", str(script), str(code_root), mode, str(manifest_path), str(out)], check=True)
    return json.loads(out.read_text(encoding="utf-8"))


# ============================================================================ scoring
def _norm(text: str) -> str:
    return " ".join(text.split())


def score(doc: dict, parsed: dict) -> tuple[dict, list[dict]]:
    """Per-document counts plus one row per cited DOI (found or not)."""
    truth = {c["doi"].lower(): c["presentation"] for c in doc["dois"]}
    entries = parsed["entries"]
    found = {e["doi"].lower() for e in entries if e["doi"]}
    expected_citations = {_norm(c) for c in doc["citations"]}
    non_doi = [_norm(e["query"]) for e in entries if not e["doi"] and not e["pdf"]]
    citation_hits = sum(q in expected_citations for q in non_doi)
    row = {"document": doc["name"], "kind": doc["kind"], "corpus": doc["corpus"],
           "cited_dois": len(truth), "dois_found": len(found & set(truth)), "wrong_dois": len(found - set(truth)),
           "cited_without_doi": len(expected_citations), "citations_found": citation_hits,
           "spurious_lookups": len(found - set(truth)) + (len(non_doi) - citation_hits) + sum(e["pdf"] for e in entries),
           "document_imported_as_paper": sum(e["pdf"] for e in entries), "total_entries": len(entries),
           "error": parsed["error"]}
    row["doi_recall"] = row["dois_found"] / max(1, row["cited_dois"])
    per_doi = [{"document": doc["name"], "kind": doc["kind"], "corpus": doc["corpus"], "doi": d,
                "presentation": how, "found": int(d in found)} for d, how in truth.items()]
    return row, per_doi


def wilson(k: int, n: int, z: float = 1.959964) -> tuple[float, float]:
    """Wilson score interval for a binomial proportion."""
    if n == 0:
        return (math.nan, math.nan)
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return centre - half, centre + half


def write_csv(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def measure(baseline_root: Path) -> None:
    from scipy import stats

    RESULTS.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="rhL") as tmp:
        work = Path(tmp)
        corpus = work / "corpus"
        corpus.mkdir()
        manifest = build_corpus(corpus)
        manifest_path = work / "manifest.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        parsed = {"baseline": run_version(baseline_root, "baseline", manifest_path, work),
                  "current": run_version(ROOT, "current", manifest_path, work)}
    documents, per_doi = [], []
    for version in ("baseline", "current"):
        for doc in manifest:
            row, dois = score(doc, parsed[version][doc["name"]])
            documents.append({"version": version, **row})
            per_doi += [{"version": version, **d} for d in dois]
    write_csv(RESULTS / f"{PREFIX}_per_document.csv", documents)
    write_csv(RESULTS / f"{PREFIX}_per_doi.csv", per_doi)

    summary = []
    for version in ("baseline", "current"):
        for corpus_name in ("synthetic", "real"):
            rows = [r for r in documents if r["version"] == version and r["corpus"] == corpus_name]
            if not rows:
                continue
            k, n = sum(r["dois_found"] for r in rows), sum(r["cited_dois"] for r in rows)
            ck, cn = sum(r["citations_found"] for r in rows), sum(r["cited_without_doi"] for r in rows)
            lookups = sum(r["total_entries"] for r in rows)
            useful = k + ck
            lo, hi = wilson(k, n)
            plo, phi = wilson(useful, lookups)
            summary.append({"version": version, "corpus": corpus_name, "documents": len(rows),
                            "cited_dois": n, "dois_found": k, "doi_recall": round(k / n, 4) if n else "",
                            "doi_recall_ci_low": round(lo, 4), "doi_recall_ci_high": round(hi, 4),
                            "citations_without_doi": cn, "citations_found": ck,
                            "citation_recall": round(ck / cn, 4) if cn else "",
                            "total_lookups": lookups, "spurious_lookups": sum(r["spurious_lookups"] for r in rows),
                            "lookup_precision": round(useful / lookups, 4) if lookups else "",
                            "lookup_precision_ci_low": round(plo, 4) if lookups else "",
                            "lookup_precision_ci_high": round(phi, 4) if lookups else "",
                            "documents_with_error": sum(bool(r["error"]) for r in rows)})
    for version in ("baseline", "current"):
        for how in PDF_PRESENTATIONS + [p for p in DOCX_PRESENTATIONS if p not in PDF_PRESENTATIONS]:
            for kind in ("pdf", "docx"):
                rows = [d for d in per_doi if d["version"] == version and d["presentation"] == how and d["kind"] == kind]
                if rows:
                    k, n = sum(d["found"] for d in rows), len(rows)
                    lo, hi = wilson(k, n)
                    summary.append({"version": version, "corpus": f"synthetic:{kind}:{how}", "documents": "",
                                    "cited_dois": n, "dois_found": k, "doi_recall": round(k / n, 4),
                                    "doi_recall_ci_low": round(lo, 4), "doi_recall_ci_high": round(hi, 4)})
    keys = list(summary[0])
    write_csv(RESULTS / f"{PREFIX}_summary.csv", [{k: s.get(k, "") for k in keys} for s in summary])

    synthetic = [d["document"] for d in documents if d["version"] == "baseline" and d["corpus"] == "synthetic"]
    lookup = {(r["version"], r["document"]): r for r in documents}
    statistics = []
    for metric in ("doi_recall", "spurious_lookups"):
        a = [lookup[("baseline", d)][metric] for d in synthetic]
        b = [lookup[("current", d)][metric] for d in synthetic]
        diffs = [y - x for x, y in zip(a, b)]
        nonzero = [x for x in diffs if x != 0]
        w = stats.wilcoxon(b, a, zero_method="wilcox") if nonzero else None
        positive = sum(x > 0 for x in nonzero)
        sign = stats.binomtest(positive, len(nonzero), 0.5) if nonzero else None
        median = sorted(diffs)[len(diffs) // 2]
        statistics.append({"metric": metric, "documents": len(diffs), "nonzero_pairs": len(nonzero),
                           "median_baseline": sorted(a)[len(a) // 2], "median_current": sorted(b)[len(b) // 2],
                           "median_difference": median, "current_better_pairs": positive if metric == "doi_recall" else len(nonzero) - positive,
                           "wilcoxon_W": w.statistic if w else "", "wilcoxon_p": f"{w.pvalue:.3g}" if w else "",
                           "sign_test_p": f"{sign.pvalue:.3g}" if sign else "",
                           "assumption_note": "Wilcoxon assumes symmetric paired differences; differences are bounded "
                                              "and skewed here, so the exact sign test is the primary inference."})
    write_csv(RESULTS / f"{PREFIX}_statistics.csv", statistics)
    for row in summary[:4]:
        print(row)
    for row in statistics:
        print(row)


# ============================================================================ external validation
CROSSREF_URL = "https://api.crossref.org/works/{doi}"
CROSSREF_HEADERS = {"User-Agent": "ReviewHunter-benchmark/1.0 (reference detection validation)"}


def validate(library_home: Path, resolve_articles: int = 0) -> None:
    """Recall on unseen real articles, against publisher-deposited Crossref references.

    Ground truth per article = the DOIs in Crossref's ``reference`` list for the
    article's own DOI (independent of this code). Detection = ``reference_detect``
    on the article PDF stored in ``library_home``. DOIs detected but absent from
    Crossref are reported as "unlisted" (data/code DOIs, references the publisher
    did not deposit with a DOI, or errors); they are not all false positives.

    With ``resolve_articles`` > 0, the first N articles' DOI-less citation
    queries also go through the importer's resolver (Crossref search + exact
    title / year / first-author corroboration). Resolved DOIs are scored as
    correct (in Crossref's list), wrong (not in it: a false identity) or left
    for review, which is the precision that matters for a user's library.
    """
    import sqlite3
    import time

    import requests

    sys.path.insert(0, str(ROOT))
    from doi_hunter_web import bulk_import, reference_detect

    connection = sqlite3.connect(f"file:{library_home / 'library.db'}?mode=ro", uri=True)
    rows = connection.execute("SELECT doi, file_path FROM items WHERE doi IS NOT NULL AND file_path IS NOT NULL "
                              "AND deleted_at IS NULL ORDER BY id").fetchall()
    results, audit = [], []

    def _locator_confirms(resolved: str, citation: str) -> bool:
        """Independent identity check: the resolved record's volume AND first page are in the citation."""
        import re
        record = requests.get(CROSSREF_URL.format(doi=resolved), headers=CROSSREF_HEADERS, timeout=30).json()["message"]
        volume = str(record.get("volume") or "")
        page = re.sub(r"^[A-Za-z]+", "", str(record.get("page") or record.get("article-number") or "").split("-")[0])
        numbers = set(re.findall(r"\d+", citation))
        return bool(volume) and bool(page) and volume in numbers and page in numbers

    for doi, file_path in rows:
        path = Path(file_path)
        if not path.is_file():
            continue
        response = requests.get(CROSSREF_URL.format(doi=doi), headers=CROSSREF_HEADERS, timeout=30)
        time.sleep(0.2)  # polite pool rate
        if response.status_code != 200:
            continue
        message = response.json()["message"]
        references = message.get("reference") or []
        truth = {r["DOI"].lower() for r in references if r.get("DOI")}
        detected = reference_detect.detect_references(filename=path.name, data=path.read_bytes(), include_citations=True)
        found = {e["metadata"]["doi"].lower() for e in detected["entries"] if e["metadata"].get("doi")}
        found.discard(doi.lower())  # the article's own DOI is not one of its references
        queries = [e for e in detected["entries"] if not e["metadata"].get("doi")]
        citation_queries = len(queries)
        hit = len(found & truth)
        resolved_ok = resolved_wrong = unresolved = undeposited = ""
        if len(results) < resolve_articles and queries:
            resolved_ok = resolved_wrong = unresolved = undeposited = 0
            for query in queries:
                payload, _details = bulk_import._resolve(query, auto_search=True)
                doi_found = ((payload or {}).get("doi") or "").lower()
                if not doi_found:
                    unresolved += 1
                elif doi_found in truth:
                    resolved_ok += 1
                    found.add(doi_found)
                elif _locator_confirms(doi_found, query["query"]):
                    # Not deposited by the publisher, but the registry record's
                    # volume and first page are printed in the citation.
                    resolved_ok += 1
                    undeposited += 1
                else:
                    resolved_wrong += 1
                    audit.append({"article": doi, "resolved_doi": doi_found, "citation": query["query"]})
                time.sleep(0.1)
        end_to_end = len(found & truth)
        results.append({"doi": doi, "journal": (message.get("container-title") or [""])[0],
                        "crossref_references": len(references), "crossref_reference_dois": len(truth),
                        "detected_dois": len(found), "detected_in_crossref": hit,
                        "recall": round(hit / len(truth), 4) if truth else "",
                        "unlisted_detected": len(found - truth), "citation_queries_without_doi": citation_queries,
                        "citations_resolved_correct": resolved_ok, "correct_but_not_deposited": undeposited,
                        "citations_resolved_wrong": resolved_wrong,
                        "citations_left_for_review": unresolved,
                        "end_to_end_recall": round(end_to_end / len(truth), 4) if truth and resolved_ok != "" else "",
                        "pdf_pages": detected.get("stats", {}).get("pages", ""), "error": "; ".join(detected["errors"])})
        print(results[-1])
    if not results:
        raise SystemExit("No PDFs with DOIs found in that library.")
    write_csv(RESULTS / f"{PREFIX}_crossref_validation.csv", results)
    if audit:
        write_csv(RESULTS / f"{PREFIX}_resolver_wrong_identities.csv", audit)
    scored = [r for r in results if r["crossref_reference_dois"]]
    k, n = sum(r["detected_in_crossref"] for r in scored), sum(r["crossref_reference_dois"] for r in scored)
    lo, hi = wilson(k, n)
    recalls = sorted(r["recall"] for r in scored)
    q = lambda f: recalls[min(len(recalls) - 1, int(f * (len(recalls) - 1) + .5))]
    summary = [{"articles": len(results), "articles_with_crossref_reference_dois": len(scored),
                "pooled_recall": round(k / n, 4), "pooled_recall_ci_low": round(lo, 4), "pooled_recall_ci_high": round(hi, 4),
                "median_recall": q(.5), "q1_recall": q(.25), "q3_recall": q(.75), "min_recall": recalls[0],
                "detected_dois_total": sum(r["detected_dois"] for r in results),
                "unlisted_detected_total": sum(r["unlisted_detected"] for r in results)}]
    resolved = [r for r in results if r["citations_resolved_correct"] != ""]
    if resolved:
        ok, wrong = sum(r["citations_resolved_correct"] for r in resolved), sum(r["citations_resolved_wrong"] for r in resolved)
        review = sum(r["citations_left_for_review"] for r in resolved)
        e2e_k = sum(round(r["end_to_end_recall"] * r["crossref_reference_dois"]) for r in resolved)
        e2e_n = sum(r["crossref_reference_dois"] for r in resolved)
        dk = sum(r["detected_in_crossref"] for r in resolved)
        plo, phi = wilson(ok, ok + wrong)
        elo, ehi = wilson(e2e_k, e2e_n)
        summary[0].update({"resolved_articles": len(resolved), "citation_queries": ok + wrong + review,
                           "citations_resolved_correct": ok, "citations_resolved_wrong": wrong, "citations_left_for_review": review,
                           "resolver_precision": round(ok / (ok + wrong), 4) if ok + wrong else "",
                           "resolver_precision_ci_low": round(plo, 4) if ok + wrong else "",
                           "resolver_precision_ci_high": round(phi, 4) if ok + wrong else "",
                           "resolved_articles_doi_only_recall": round(dk / e2e_n, 4),
                           "resolved_articles_end_to_end_recall": round(e2e_k / e2e_n, 4),
                           "end_to_end_recall_ci_low": round(elo, 4), "end_to_end_recall_ci_high": round(ehi, 4)})
    write_csv(RESULTS / f"{PREFIX}_crossref_summary.csv", summary)
    print(summary[0])


# ============================================================================ plot
def plot() -> None:
    """Four panels: synthetic recall by presentation, noise, the real report, Crossref validation."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({"font.size": FONT_SIZE, "font.family": "DejaVu Sans", "axes.spines.top": False,
                         "axes.spines.right": False, "svg.fonttype": "none"})
    summary = list(csv.DictReader((RESULTS / f"{PREFIX}_summary.csv").open(encoding="utf-8")))
    documents = list(csv.DictReader((RESULTS / f"{PREFIX}_per_document.csv").open(encoding="utf-8")))
    statistics = {r["metric"]: r for r in csv.DictReader((RESULTS / f"{PREFIX}_statistics.csv").open(encoding="utf-8"))}
    crossref_path = RESULTS / f"{PREFIX}_crossref_validation.csv"
    crossref = list(csv.DictReader(crossref_path.open(encoding="utf-8"))) if crossref_path.is_file() else []
    fig, axes = plt.subplots(1, 4, figsize=FIG_SIZE, gridspec_kw={"width_ratios": [2.7, 1.0, 0.8, 1.3]},
                             constrained_layout=True)

    # A. DOI recall by presentation x file type (synthetic, pooled, Wilson 95% CI)
    ax = axes[0]
    groups = [s["corpus"].split(":", 1)[1] for s in summary if s["version"] == "current" and s["corpus"].startswith("synthetic:")]
    for offset, version in ((-BAR_WIDTH / 2, "baseline"), (BAR_WIDTH / 2, "current")):
        rows = {s["corpus"].split(":", 1)[1]: s for s in summary if s["version"] == version and s["corpus"].startswith("synthetic:")}
        values = [float(rows[g]["doi_recall"]) for g in groups]
        low = [v - float(rows[g]["doi_recall_ci_low"]) for g, v in zip(groups, values)]
        high = [float(rows[g]["doi_recall_ci_high"]) - v for g, v in zip(groups, values)]
        xs = [i + offset for i in range(len(groups))]
        ax.bar(xs, values, BAR_WIDTH * .75, color=COLORS[version], label=version, yerr=[low, high],
               error_kw={"elinewidth": .5, "capsize": 1.2, "ecolor": "#475569"})
    for i, g in enumerate(groups):
        ax.text(i, 1.07, f"n={rows[g]['cited_dois']}", ha="center", va="bottom", fontsize=FONT_SIZE - 2.5, color="#475569")
    labels = [g.replace(":", " | ").replace("_", " ") for g in groups]
    ax.set_xticks(range(len(groups)), labels, rotation=40, ha="right", rotation_mode="anchor", fontsize=FONT_SIZE - 1.5)
    ax.set_ylim(0, 1.25)
    ax.set_yticks([0, .25, .5, .75, 1])
    ax.set_ylabel("DOI recall (95% CI)")
    ax.set_title("A  Synthetic: cited DOIs found", loc="left", fontweight="bold")
    ax.legend(frameon=False, loc="upper left", bbox_to_anchor=(0, 1.0), ncol=2, fontsize=FONT_SIZE - 1,
              borderaxespad=0, handlelength=1)

    # B. Spurious lookups per synthetic document (paired lines)
    ax = axes[1]
    by = {v: [int(r["spurious_lookups"]) for r in documents if r["version"] == v and r["corpus"] == "synthetic"]
          for v in ("baseline", "current")}
    for a, b in zip(by["baseline"], by["current"]):
        ax.plot([0, 1], [a, b], color="#cbd5e1", lw=.4, zorder=1)
    for i, v in enumerate(("baseline", "current")):
        ax.scatter([i] * len(by[v]), by[v], s=6, color=COLORS[v], zorder=2, linewidths=0)
    st = statistics["spurious_lookups"]
    ax.set_xticks([0, 1], ["baseline", "current"])
    ax.set_xlim(-.4, 1.4)
    ax.set_ylim(-.5, max(by["baseline"]) * 1.3 + 1)
    ax.set_ylabel("Spurious lookups / document")
    ax.set_title("B  Noise", loc="left", fontweight="bold")
    ax.text(.98, .98, f"n={st['documents']} docs\nsign test\np={st['sign_test_p']}", transform=ax.transAxes,
            ha="right", va="top", fontsize=FONT_SIZE - 2)

    # C. Real report: user's independent DOI list as truth
    ax = axes[2]
    real = {s["version"]: s for s in summary if s["corpus"] == "real"}
    if real:
        for i, v in enumerate(("baseline", "current")):
            k, n = int(real[v]["dois_found"]), int(real[v]["cited_dois"])
            ax.bar(i, k / n, .35, color=COLORS[v])
            ax.text(i, k / n + .03, f"{k}/{n}", ha="center", va="bottom", fontsize=FONT_SIZE - 1.5)
        ax.set_xticks([0, 1], ["baseline", "current"])
        ax.set_xlim(-.6, 1.6)
        ax.set_ylim(0, 1.15)
        ax.set_yticks([0, .5, 1])
        ax.set_ylabel("Recall vs user's DOI list")
    ax.set_title("C  Real report", loc="left", fontweight="bold")

    # D. Unseen real articles: recall of Crossref-deposited reference DOIs
    ax = axes[3]
    if crossref:
        offline = [float(r["recall"]) for r in crossref if r["recall"] != ""]
        ax.scatter([0] * len(offline), offline, s=7, color=COLORS["current"], linewidths=0, alpha=.8)
        ax.hlines(sorted(offline)[len(offline) // 2], -.22, .22, color="#0f172a", lw=1)
        labels = [f"DOIs only\n(n={len(offline)})"]
        resolved = [r for r in crossref if r.get("end_to_end_recall")]
        if resolved:
            before = [float(r["recall"]) for r in resolved]
            after = [float(r["end_to_end_recall"]) for r in resolved]
            for a, b in zip(before, after):
                ax.plot([0.75, 1.25], [a, b], color="#cbd5e1", lw=.5, zorder=1)
            ax.scatter([0.75] * len(before), before, s=7, color=COLORS["baseline"], linewidths=0, zorder=2)
            ax.scatter([1.25] * len(after), after, s=7, color=COLORS["current"], linewidths=0, zorder=2)
            ok = sum(int(r["citations_resolved_correct"]) for r in resolved)
            flagged = sum(int(r["citations_resolved_wrong"]) for r in resolved)
            audit_path = RESULTS / f"{PREFIX}_resolver_wrong_identities.csv"
            audited = list(csv.DictReader(audit_path.open(encoding="utf-8"))) if audit_path.is_file() else []
            confirmed_wrong = sum(r.get("manual_verdict", "unreviewed") not in ("correct", "same work (preprint)") for r in audited)
            ax.text(.98, .99, f"citations matched: {ok + flagged}\n"
                    f"flagged by audit: {flagged}\nconfirmed wrong: {confirmed_wrong}",
                    transform=ax.transAxes, ha="right", va="top", fontsize=FONT_SIZE - 2)
            ax.set_xticks([0, 0.75, 1.25], labels + ["subset\nDOIs", f"+ citations\n(n={len(resolved)})"],
                          fontsize=FONT_SIZE - 1.5)
        else:
            ax.set_xticks([0], labels)
        ax.set_xlim(-.4, 1.6)
        ax.set_ylim(-.03, 1.05)
        ax.set_ylabel("Recall of deposited reference DOIs")
    ax.set_title("D  Unseen articles", loc="left", fontweight="bold")

    for suffix in ("png", "pdf", "svg"):
        fig.savefig(RESULTS / f"{PREFIX}.{suffix}", dpi=220)
    print("saved", RESULTS / f"{PREFIX}.png")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    m = sub.add_parser("measure")
    m.add_argument("--baseline-root", type=Path, required=True, help="checkout of the previous release")
    v = sub.add_parser("validate")
    v.add_argument("--library", type=Path, required=True, help="REVIEWHUNTER_HOME of a library with article PDFs (read only)")
    v.add_argument("--resolve", type=int, default=0, help="resolve DOI-less citations online for the first N articles")
    sub.add_parser("plot")
    args = parser.parse_args()
    if args.command == "measure":
        measure(args.baseline_root)
    elif args.command == "validate":
        validate(args.library, args.resolve)
    else:
        plot()


if __name__ == "__main__":
    main()
