"""Reference detection in documents: DOIs among prose, links, damaged text, bibliographies.

Fixtures are built in memory: a minimal PDF writer (Helvetica text lines plus
URI link annotations, which pypdf reads back exactly as real producers write
them) and DOCX archives assembled with zipfile. No network, no real library.
"""
import io
import time
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from doi_hunter_web import bulk_api, bulk_import as bulk, reference_detect as rd


from document_fixtures import make_docx, make_pdf, para


def dois(result):
    assert not result["errors"], result
    return [e["metadata"]["doi"] for e in result["entries"] if e["metadata"].get("doi")]


def citations(result):
    return [e["query"] for e in result["entries"] if not e["metadata"].get("doi")]


# ----------------------------------------------------------------------------- PDF
def test_pdf_dois_among_prose_and_link_only_reference():
    """The user's case: a French report, DOIs inline, one work cited only by a link."""
    pdf = make_pdf([
        ["Synthese bibliographique", "Les etudes les plus influentes ne sont pas les plus recentes."],
        ["01 Mapping genomic loci implicates genes", "Trubetskoy et al. | Nature | 2022", "DOI : 10.1038/s41586-022-04434-5",
         "02 Rare coding variants", "DOI : 10.1038/s41586-022-04556-w."],
        ["Lu et al., Nature Neuroscience (2026) : etude multicentrique de replication",
         "Bibliographie integrale : DOI cliquables", "01. Trubetskoy et al. (2022). Mapping. Nature. DOI :",
         "10.1038/s41586-022-04434-5."],
    ], links={1: ["https://doi.org/10.1038/s41586-022-04434-5"], 2: ["https://doi.org/10.1038/s41593-026-02500-z"]})
    result = rd.detect_references(filename="report.pdf", data=pdf)
    assert dois(result) == ["10.1038/s41586-022-04434-5", "10.1038/s41586-022-04556-w", "10.1038/s41593-026-02500-z"]
    assert result["stats"]["dois_link_only"] == 1
    assert "link only" in result["entries"][-1]["source"]
    assert citations(result) == []  # the only bibliography entry already has its DOI


def test_pdf_text_damage_is_repaired():
    """Hyphen-wrapped suffix, spaced prefix, glued trailing word fixed by the link."""
    pdf = make_pdf([[
        "See 10.1038/s41586-", "022-04434-5 for details.",
        "and doi 10. 1109/ACCESS.2020.2988796 too.",
        "Tian et al. Science. DOI: 10.1126/science.adp7520.Note editoriale",
    ]], links={0: ["https://doi.org/10.1126%2Fscience.adp7520"]})
    assert dois(rd.detect_references(filename="damaged.pdf", data=pdf)) == [
        "10.1038/s41586-022-04434-5", "10.1109/access.2020.2988796", "10.1126/science.adp7520"]


def test_pdf_bibliography_without_dois_becomes_citation_queries_only_inside_section():
    pdf = make_pdf([
        ["Introduction", "Smith J, Doe A. This sentence in the prose mentions 2019 and should never be a query."],
        ["References",
         "1. Smith J, Doe A. Dopamine neurons encode reward prediction errors in mice. Nature. 2019;570:65-70.",
         "2. Brown K. A second study of cerebellar contributions to social behaviour in rodents.",
         "Neuron. 2021;109:1-12.",
         "3. Green P. Third paper with its identifier. Cell. 2020. doi:10.1016/j.cell.2020.01.001",
         "Acknowledgements", "We thank the funding agencies for their support during 2018 and 2019 projects."],
    ])
    result = rd.detect_references(filename="paper.pdf", data=pdf)
    assert dois(result) == ["10.1016/j.cell.2020.01.001"]
    found = citations(result)
    assert len(found) == 2
    assert found[0].startswith("Smith J, Doe A. Dopamine neurons")
    assert found[1].endswith("Neuron. 2021;109:1-12.")  # wrapped continuation joined
    assert not any("thank" in c for c in found)  # acknowledgements closed the section
    no_citations = rd.detect_references(filename="paper.pdf", data=pdf, include_citations=False)
    assert citations(no_citations) == [] and dois(no_citations) == ["10.1016/j.cell.2020.01.001"]


def test_unnumbered_author_led_bibliography_and_running_headers():
    header = "Journal of Tests 2024 | Running header"
    pdf = make_pdf([
        [header, "Body text."],
        [header, "Bibliography", "Smith, J. (2019). A long enough title about neural population dynamics.",
         "Journal of Neuroscience, 39, 1-10.", "Doe, A. B. (2020). Another title on synaptic plasticity rules in cortex."],
        [header, "Zhang, Q. (2021). Third title regarding striatal dopamine and learning signals. PNAS."],
    ])
    found = citations(rd.detect_references(filename="list.pdf", data=pdf))
    assert len(found) == 3
    assert found[0] == "Smith, J. (2019). A long enough title about neural population dynamics. Journal of Neuroscience, 39, 1-10."
    assert not any("Running header" in c for c in found)


def test_pdf_without_text_or_references_is_reported():
    empty = make_pdf([[]])
    result = rd.detect_references(filename="scan.pdf", data=empty)
    assert result["errors"] == ["No DOI or bibliography entry was found in this document."]
    assert any("OCR" in w for w in result["warnings"])
    assert rd.detect_references(filename="fake.pdf", data=b"not a pdf")["errors"]


# ----------------------------------------------------------------------------- Word / text
def test_docx_hyperlinks_footnotes_and_zotero_fields():
    zotero = ('<w:p><w:r><w:instrText>ADDIN ZOTERO_ITEM CSL_CITATION {"citationItems":[{"itemData":'
              '{"DOI":"10.1016/j.neuron.2023.11.023","title":"x"}}]}</w:instrText></w:r>'
              '<w:r><w:t>(Author, 2023)</w:t></w:r></w:p>')
    field = '<w:p><w:r><w:instrText> HYPERLINK "https://doi.org/10.1073/pnas.2501331122" </w:instrText></w:r></w:p>'
    docx = make_docx(para("A long paragraph of prose without any identifier at all.") + zotero + field
                     + para("Printed: https://doi.org/10.1038/s41593-021-00972-9."),
                     rels=["https://example.org/home", "https://doi.org/10.1126/science.adp7520"],
                     footnotes=para("See doi:10.1038/s41586-024-08038-z"))
    found = dois(rd.detect_references(filename="review.docx", data=docx))
    assert set(found) == {"10.1016/j.neuron.2023.11.023", "10.1073/pnas.2501331122", "10.1038/s41593-021-00972-9",
                          "10.1126/science.adp7520", "10.1038/s41586-024-08038-z"}
    assert citations(rd.detect_references(filename="review.docx", data=docx)) == []


def test_docx_bibliography_paragraphs_are_not_glued_to_footnotes():
    """Each Word paragraph is one entry; trailing notes cannot merge into the last one."""
    entries = ["Smith, J. (2019). A long enough title about neural population dynamics. Neuron, 1, 1-9.",
               "Doe, A. (2020). Another title on synaptic plasticity rules in cortex. eLife, 9, 1-20."]
    docx = make_docx(para("Bibliography") + "".join(map(para, entries)) + para("(Author, 2024)"),
                     footnotes=para("Source: doi:10.1038/s41586-024-08038-z"))
    result = rd.detect_references(filename="list.docx", data=docx)
    assert citations(result) == entries
    assert dois(result) == ["10.1038/s41586-024-08038-z"]


def test_docx_archive_bounds_still_apply():
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w") as archive:
        archive.writestr("../evil.xml", "x")
        archive.writestr("word/document.xml", "<x/>")
    assert "unsafe" in rd.detect_references(filename="bad.docx", data=target.getvalue())["errors"][0]


def test_text_file_and_doc_rejection():
    text = "Notes on reading.\nThe key paper is 10.1038/s41592-026-03289-2, see also https://doi.org/10.1038/S41586-025-10000-6."
    assert dois(rd.detect_references(filename="notes.txt", data=text.encode())) == [
        "10.1038/s41592-026-03289-2", "10.1038/s41586-025-10000-6"]
    assert ".docx" in rd.detect_references(filename="old.doc", data=b"x")["errors"][0]


# ----------------------------------------------------------------------------- importer integration
def test_parse_sources_detect_mode_dedupes_across_documents(tmp_path):
    a = tmp_path / "a.pdf"
    a.write_bytes(make_pdf([["DOI 10.1234/alpha and 10.1234/beta"]]))
    b = tmp_path / "b.txt"
    b.write_text("Again 10.1234/BETA plus 10.1234/gamma", encoding="utf-8")
    entries, warnings = bulk.parse_sources("", [(a, "a.pdf"), (b, "b.txt")], detect_references=True)
    assert [e["query"] for e in entries] == ["10.1234/alpha", "10.1234/beta", "10.1234/gamma"]
    assert entries[0]["source"].startswith("a.pdf:")
    assert any("more than one document" in w for w in warnings)


def test_without_detect_mode_a_pdf_is_still_a_paper(tmp_path):
    """Regression guard: an ordinary paper PDF must not explode into its references."""
    path = tmp_path / "paper.pdf"
    path.write_bytes(make_pdf([["References", "1. 10.1234/one", "2. 10.1234/two"]]))
    entries, _ = bulk.parse_sources("", [(path, "paper.pdf")])
    assert len(entries) == 1 and entries[0]["pdf_path"] == str(path)


def test_http_detect_upload_creates_named_collection(library, monkeypatch):
    """End to end: upload a report, detect DOIs, resolve offline, fill a new collection."""
    registry = {"10.1234/alpha": "Alpha study of reward circuits", "10.1234/beta": "Beta study of social behaviour"}
    monkeypatch.setattr(bulk.metadata, "fetch_doi", lambda doi: {"doi": doi, "title": registry[doi], "year": 2024})
    app = FastAPI()
    app.include_router(bulk_api.router)
    client = TestClient(app)
    pdf = make_pdf([["Our selection: DOI 10.1234/alpha."], ["Also important"]], links={1: ["https://doi.org/10.1234/beta"]})
    response = client.post("/api/bulk-import", files=[("files", ("Top papers.pdf", pdf, "application/pdf"))],
                           data={"detect_references": "true", "include_citations": "true", "auto_download": "false",
                                 "new_collection_name": "Top papers"})
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["total"] == 2 and job["collection"]["name"] == "Top papers"
    deadline = time.monotonic() + 5
    while (snap := bulk.snapshot(job["job_id"]))["status"] not in bulk.TERMINAL or "finished_at" not in snap:
        assert time.monotonic() < deadline
        time.sleep(.01)
    assert [r["status"] for r in snap["records"]] == ["created", "created"]
    assert sorted(r["title"] for r in snap["records"]) == sorted(registry.values())
    assert any("2 DOIs detected" in w for w in snap["warnings"])
    rows = bulk.db.get_conn().execute("SELECT COUNT(*) FROM item_collections WHERE collection_id=?",
                                      (job["collection"]["id"],)).fetchone()[0]
    assert rows == 2


@pytest.mark.parametrize("flag", ["false", None])
def test_http_upload_without_flag_keeps_paper_behaviour(library, monkeypatch, flag):
    monkeypatch.setattr(bulk.pdf_ingest, "ingest_pdf", lambda data, **kw: {"item_id": 1, "title": "Paper", "existing": False})
    app = FastAPI()
    app.include_router(bulk_api.router)
    data = {"auto_download": "false", "auto_search": "false"}
    if flag:
        data["detect_references"] = flag
    response = TestClient(app).post("/api/bulk-import", files=[("files", ("p.pdf", make_pdf([["10.1234/x 10.1234/y"]]), "application/pdf"))], data=data)
    assert response.status_code == 202 and response.json()["total"] == 1
