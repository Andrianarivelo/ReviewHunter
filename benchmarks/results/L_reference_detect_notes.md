# Benchmark L: importing the works a document cites (v2.12.0)

Script: `benchmarks/benchmark_reference_detect.py` (`measure`, `validate`, `plot`).
Launcher: `benchmarks/Run_Reference_Detection_Benchmark.cmd` (offline parts).
Baseline: previous release `d0e6aec` (2.11.1), run from a separate git worktree.

## Question

Given a document that cites papers (report, review, reading list), how many cited works
does the importer turn into lookups, and how many lookups are noise? The baseline has no
reference mode: a PDF is imported as one paper, a `.docx` gives one lookup per paragraph.

## 1. Synthetic corpus (exact ground truth), `measure`

40 seeded documents (20 PDF, 20 DOCX), 267 cited DOIs in 12 presentation types, 100
bibliography entries without DOI, prose distractors (doses, p values, year ranges, version
numbers, non-DOI URLs). Pooled values with Wilson 95% intervals.

| | baseline | current |
|---|---|---|
| DOI recall | 31/267 (11.6%) | 267/267 (100%, CI 98.6-100) |
| Citation entries without DOI found | 61/100 | 100/100 |
| Spurious lookups (median per document) | 7 | 0 |

Paired per-document tests (n = 40): recall and spurious lookups both differ in all 40
pairs; exact sign test p = 1.8e-12 for each (primary). Wilcoxon signed-rank p = 1.5e-8
(recall), 2.2e-8 (noise), reported for completeness only: paired differences are bounded
and skewed, so its symmetry assumption is not met.

**Caveat:** the detector and this corpus were written together, so 100% here only shows
that each mechanism works as designed. It is not an accuracy estimate.

## 2. The user's real report (PDF), truth = the user's own DOI list

`top_30_neurosciences_2021_2026.pdf` vs `top_30_doi_neurosciences.csv`: baseline 0/30,
current 30/30. One extra DOI was detected (`10.1038/s41593-026-02500-z`, linked only, cited in
the text as "Lu et al., Nature Neuroscience (2026)"). It is a genuine citation absent from
the list, so it counts as noise against the list but is a correct detection. This file
was also looked at during development.

## 3. Unseen real articles vs Crossref, `validate`

The 29 article PDFs downloaded by the import of section 2 (Nature, Nature Neuroscience,
Cell, Neuron, Science, PNAS, Nature Methods). Truth = DOIs in the publisher-deposited
Crossref `reference` list of each article. None was used to design the detector.

* **DOIs alone:** pooled recall 22.1% (CI 20.4-23.9), median 3.3%. Nature-family reference
  lists print no DOIs, Cell-press and some others do (recall 0.77-0.97 on those).
* **DOIs + citation matching** (6 articles with DOI-less lists, 384 citation queries resolved
  online with the importer's own resolver): recall 2.75% -> **50.4%** (CI 45.3-55.5).
  206 citations matched, 178 (46%) left for review rather than guessed.
* **Identity errors:** a strict automatic audit (the resolved record's volume and first page
  both printed in the citation) flagged 5 of 206; all 5 were checked by hand and are the
  right works (2 registry records lack a page or volume, 2 article-number formats, 1 medRxiv
  preprint of a citation printed as "Submitted (2020)"). Confirmed false identities: 0/206
  (Wilson CI for the error rate 0-1.8%). See `L_reference_detect_resolver_wrong_identities.csv`.

### What the validation changed in the code

1. Heading-less numbered reference lists (Nature puts "1. Author..." right after the last
   paragraph) were missed: added `_numbered_runs`.
2. One real false identity in run 1: a yearbook digest that copies the original's title,
   authors and year (`10.1530/ey.17.14.3` for Karczewski et al., Nature 581, 434-443).
   Added `_locator_matches`: when a citation prints "volume, pages", the candidate must
   share its volume or first page. On re-examined articles it rejected no correct match.
3. Crossref 429/5xx responses were read as "no record" (fetch) and "no hit" (search), which
   turned real works into "not found" under load: shared bounded retry `_crossref_get`.
   Run-to-run end-to-end recall on the same 6 articles: 42.2% (run 2) -> 50.4% (run 3).

Files: `L_reference_detect_crossref_validation.csv`, `_crossref_summary.csv`,
`_resolver_audit_run1.csv` (manual audit of run 1, before the locator rule).

## 4. Throughput (real import of the report, live network, n = 1 per version)

`L_reference_detect_throughput.csv`. Baseline sequential: 476 s, references appear one by
one. Current two-phase: all 31 references saved after 15.5 s, total 283 s with PDFs fetched
three at a time; same 29/31 PDFs (2 unavailable: publisher 403, Sci-Hub blocked by the
network filter). Run 2 is kept and marked invalid (rate limited, it exposed bug 3 above).
Single runs on a shared network: the 1.7x total is indicative; the 15 s to a complete
collection follows from the design.

## Limits

* Citation matching is deliberately conservative: about half of DOI-less references end as
  "review needed" (books, conference abstracts, title variants, short titles).
* Scanned PDFs have no text layer; OCR is not performed.
* Two-column PDFs whose extraction interleaves columns can split or merge entries; DOIs
  are unaffected, citation entries may not match (then left for review).
