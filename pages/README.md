# ReviewHunter for GitHub Pages

[Open ReviewHunter](https://andrianarivelo.com/ReviewHunter/) in a modern browser. The first visit opens a sample library. Choose **Sample library → My library** for your own space, or use **Add papers**. Adding papers switches to My library. The sample and personal papers remain separate.

## Your library

- Import BibTeX, RIS, JSON (including CSL JSON), PDF or CSV. CSV needs a `title` column. Optional columns include `authors`, `year`, `journal`, `doi`, `abstract`, `keywords`, `collections` and `note`. Separate names and collection labels with semicolons. Duplicate DOIs and matching title/year combinations are skipped.
- DOI lookup sends the requested identifier to Crossref. It requires a connection. Local PDF extraction uses PDF.js. Image-only scans need OCR. Verify the title and authors after import.
- Open a paper to edit it, write notes, copy the reference or see the PDF. Choose **Library settings → Export JSON** for a portable copy of metadata, notes and extracted text. Retain the original PDF files separately.
- IndexedDB storage belongs to this browser profile and site origin. Other scripts served from that origin can access it. Clearing site data, private browsing or storage eviction can remove it. There is no account, cloud sync, or automatic access to the desktop database.
- The service worker caches only the built app and public sample. Let the first online visit finish caching before going offline. After deployment, close older app tabs and reopen to use the new version.

## What runs where

GitHub Pages serves static assets. GitHub Actions tests and redeploys them after changes to the site, shared app or workflow on `main`. A failed test prevents deployment. The site does not require a developer machine, scheduled job, API token or continuously running server. Computation happens when someone uses the app.

Overview, Timeline, Authors and Journals use the same JavaScript aggregation on desktop and web. For Concepts, Words, Goals and Methodology, a dedicated worker runs the desktop analysis modules in self-hosted Pyodide. Each text analysis is capped at 2,000 papers, with an independent cap for comparisons. Counts, word patterns and inferred research aims need to be interpreted against the available text. A detected method is a cue to read the source.

The desktop edition also offers nested collections, advanced bibliography styles, annotation, PDF retrieval, browser and Word integration, shared libraries and Drive backups. The two editions have separate storage.

## Sample sources

The example is a fixed selection of 173 sleep and memory papers from OpenAlex, 2013–2025. It is intended for exploring the controls. Counts describe the sample and cannot establish trends in the wider literature. Collections are generated from title and keyword matches and may overlap.

[OpenAlex query](https://api.openalex.org/works?filter=title.search:sleep%20memory,from_publication_date:2013-01-01,to_publication_date:2025-12-31,locations.license:cc-by,has_abstract:true&per_page=100) • [OpenAlex licensing](https://docs.openalex.org/) • [CC BY](https://creativecommons.org/licenses/by/4.0/)

The first two result pages were filtered to articles with a primary location marked CC BY, a DOI, a source name, both search stems in the title and at least 220 characters of abstract text. Abstracts were reconstructed from OpenAlex's inverted indices, with markup removed and whitespace normalized. Each record in `sample.json` credits the authors and links to the original via its DOI. Refer to the article for the precise license version. The ReviewHunter code license does not apply to third-party abstracts.

## Build and verify

Use Node 22.12+ and a recent Chrome or Chromium. From this directory run

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run smoke
python -m http.server 3000 --directory dist
```

Set `CHROME_BIN` if Chrome is outside the standard Linux paths. The smoke test serves the distribution under `/ReviewHunter/` and tests browser storage, imports, offline operation, all eight views and a mobile viewport. Do not serve the repository root. The build copies only allowlisted assets to `dist/`. The GitHub Pages source must be **GitHub Actions**. The workflow can also be started manually on `main` to redeploy.
