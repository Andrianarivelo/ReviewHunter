# ReviewHunter for GitHub Pages

[Open ReviewHunter](https://andrianarivelo.com/ReviewHunter/) in a modern browser. The first visit opens a sample library. Choose **Sample library → My library** for your own space, or use **Add papers**. Adding papers switches to My library. The sample and personal papers remain separate.

## Your library

- Import BibTeX, RIS, JSON (including CSL JSON), PDF or CSV. CSV needs a `title` column. Optional columns include `authors`, `year`, `journal`, `doi`, `abstract`, `keywords`, `collections` and `note`. Separate names and collection labels with semicolons. Duplicate DOIs and matching title/year combinations are skipped.
- DOI lookup sends the requested identifier to Crossref. It requires a connection. Local PDF extraction uses PDF.js. Image-only scans need OCR. Verify the title and authors after import.
- Open a paper to edit it, write notes, copy the reference or see the PDF. Choose **Library settings → Export JSON** for a portable copy of metadata, notes and extracted text. Retain the original PDF files separately.
- IndexedDB storage belongs to this browser profile and site origin. Other scripts served from that origin can access it. Clearing site data, private browsing or storage eviction can remove it. Desktop sync is optional and opens a separate library.
- The service worker caches only the built app and public sample. Let the first online visit finish caching before going offline. After deployment, close older app tabs and reopen to use the new version.

## Desktop sync

**Use one desktop as the library owner.** It sends a private copy to Google Drive, receives edits from other devices and checks for changes every two minutes while running. The web app checks once a minute while visible and when you return to it. Google Drive may take longer to transfer files. You can read the last synced copy while the desktop is off. New web edits wait in Drive until the desktop runs again.

### 1. Enable the desktop library

1. Back up your library. If your desktop app has no **Web library** card, [download the current desktop source with installers](https://github.com/Andrianarivelo/ReviewHunter/archive/refs/heads/main.zip) and extract it. Run `Install-ReviewHunter.bat` on Windows, `Install ReviewHunter.command` on macOS, or `bash install.sh` on Linux from that folder. Restart ReviewHunter.
2. Open **Settings → Google Drive & Backup**. Choose one connection below. Use your own Google account and keep all sync folders private.
3. In **Web library**, choose whether to include attached PDFs and indexed text. Click **Enable web sync**. Wait for the first paper count. If using Drive for desktop, also wait for Google Drive to finish uploading. Use **Sync now** in the Web library card for an immediate check. **Back up to Drive** creates backups independently. It does not activate the web library. The current desktop publishes papers before uploading PDF copies, so you can read them during the first upload.

| Desktop connection | Choose this on the website | Google access |
| --- | --- | --- |
| **Google Drive API** | Google Drive API | `drive.file` allows read and write access to files associated with the app. Create the desktop and web OAuth clients in **the same Google Cloud project**. This option limits access to app files. |
| **Google Drive for desktop** | Google Drive for desktop | Set the desktop folder to the **root of your private My Drive**. The web app needs `drive.readonly` to find desktop-created files, which grants read access to all of Drive. It also needs `drive.file` to create its own inbox for web edits. Google classifies broad Drive read access as a restricted scope. |
| A computer with the synced folder already mounted | Open a synced folder instead | In a browser with directory access, select the `ReviewHunter Web …` folder and allow read and write access. No web OAuth client needed. Skip step 2. |

### 2. Set up Google sign-in once

1. In [Google Cloud](https://console.cloud.google.com/apis/library/drive.googleapis.com), select your project and enable the **Google Drive API**.
2. Set up **Google Auth Platform**. For personal use in testing, add your Google account under [Audience → Test users](https://console.cloud.google.com/auth/audience). Under **Data access**, enable the scopes in the table for your connection. Workspace administrators can restrict these permissions.
3. In [Clients](https://console.cloud.google.com/auth/clients), create an OAuth client of type **Web application**. Under **Authorized JavaScript origins** add `https://andrianarivelo.com` with no path or trailing slash. If you host your own copy, use the exact origin shown in the app. The web app uses a popup and needs no redirect URI.
4. Copy the **public client ID** ending in `.apps.googleusercontent.com`. Keep the desktop JSON, client secrets, tokens and your private folder contents out of GitHub and the web form.

### 3. Connect on a phone or another computer

Open [Desktop sync](https://andrianarivelo.com/ReviewHunter/#drive) or choose **Connect Drive**. Select the connection from step 1, paste the public Web client ID and click **Connect with Google**. Allow popups and choose the same account. If several private libraries are found, select the folder shown on desktop.

The browser remembers your public client ID, connection type and pending receipt IDs. Google authorization stays in memory. Reconnect after reloading or when the access token expires. **Disconnect** leaves your Google account signed in to Google and returns to your browser library. Revoke app access in your [Google account](https://myaccount.google.com/connections) if needed. On a shared computer, close any Drive PDF tabs and sign out of Google as well.

Site owners can optionally set the GitHub Actions **repository variable** `REVIEWHUNTER_GOOGLE_CLIENT_ID` to a public Web client ID and rerun **ReviewHunter Pages** to prefill the field. This value becomes public in the bundle.

### What changes in each direction

- All active papers, authors, dates, journals, abstracts, identifiers, stars, collection paths, keywords and tags feed the web view. The eleven Insights are recomputed on the device. Indexed text improves text-based views. PDFs open on demand.
- From the connected web library, add papers or PDFs, edit metadata, assign collections, star papers, write web notes and move papers to desktop Trash. A web note is a dedicated child note on desktop. Edits to that note return as plain text. Other notes, private annotations, unrelated attachments, credentials and settings stay outside the web copy. Existing desktop tags and subjects contribute to analysis separately from editable keywords. The separate browser **My library** stays local.
- The web app sends a signed change file when you save. Pending changes appear in the current tab. Wait for desktop confirmation before editing that paper again. Other devices receive confirmed changes on their next check. Keep both sync folders private. A person with access to the snapshot and inbox can submit edits.
- If the paper changed in the meantime, the desktop keeps its copy and saves the proposed change for review under **Web library**. A conflicting batch is rejected as a unit. Copy any wanted edits before choosing **Mark reviewed**. With Drive for desktop, local software cannot verify the cloud sharing permissions. Do not select a shared directory.
- Web imports allow up to 100 papers and a 32 MiB encoded change file at once, with up to 16 MiB per PDF. Use the desktop for larger files. The uncompressed snapshot limit is 128 MiB. If it is too large, pause sync, deselect indexed text and enable it again.
- **Pause** stops desktop updates. Pending web edits can still arrive and will be processed when resumed. Sync is separate from backups. The private `ReviewHunter Web …` folder holds the current compressed library and optional PDF copies. In folder mode, Google sign-in also creates `ReviewHunter Inbox …` at the My Drive root on the first edit. Previous PDF copies and signed change files remain in Drive, including after a paper is trashed. To retire a library, finish pending changes, pause, disconnect clients and remove its folders from Drive yourself.

### Troubleshooting

If Google Drive shows **Connected** but Web library shows **Waiting for desktop**, open the desktop **Web library** card and enable it. The site checks every 15 seconds while this panel is open. **Folder found** means the web folder exists but its private library file is not available yet. Earlier desktop versions send PDF copies first. Keep the desktop app running and look for the latest PDF time on the web. **Check now** repeats the search without asking you to sign in again.

If sign-in fails, check the exact JavaScript origin, test user and Drive API project. For a missing library, verify that both sides use the same connection type and account, and the folder and files belong to you and are unshared. A standalone CSV export or a desktop backup cannot serve as a sync library. After changing Google accounts, disconnect the desktop API and explicitly enable web sync again. If a browser still shows the old interface, close older tabs and reopen the site after the service worker updates.

## What runs where

GitHub Pages serves static assets. GitHub Actions tests and redeploys them after changes to the site, shared app or workflow on `main`. A failed test prevents deployment. The site does not require a developer machine, scheduled job, API token or continuously running server. Computation happens when someone uses the app.

Overview, Timeline, Topic trends, Research connections, Similar papers, Authors and Journals use the same JavaScript aggregation on desktop and web. For Concepts, Words, Goals and Methodology, a dedicated worker runs the desktop analysis modules in self-hosted Pyodide. Each text analysis is capped at 2,000 papers, with an independent cap for comparisons. Counts, word patterns and inferred research aims need to be interpreted against the available text. A detected method is a cue to read the source.

### Reading the new charts

All three charts use the selected library or collection. Metadata analyses use the entire selection on Pages and up to 2,000 papers on desktop. Use the evidence panel to see individual papers. PNG exports include chart labels and a legend where needed. CSV and JSON include the numeric results.

- [**Topic trends**](https://andrianarivelo.com/ReviewHunter/#insights/trends) counts each topic once per dated paper. Band thickness shows counts or the fraction of all papers in each period. A paper can have several topics. The comparison uses the first and last halves of the displayed periods, skipping the middle period if needed. Rising and declining topics need at least two papers. A change from 10% to 15% is an increase of 5 percentage points.
- [**Research connections**](https://andrianarivelo.com/ReviewHunter/#insights/connections) draws the most frequent topics and up to seven authors or journals represented among those topics. A ribbon counts distinct papers shared by its endpoints. Lift equals the observed count divided by the expected count under independence, computed across papers with both fields. The lift ranking requires at least two shared papers. Small samples can produce large ratios.
- [**Similar papers**](https://andrianarivelo.com/ReviewHunter/#insights/similar) computes cosine similarity from distinct title words and exact keyword phrases. Weights are 1 + ln((1 + paper count) / (1 + papers with the term)). Frequent English title words are filtered. The eight closest papers with a nonzero score appear in the chart. The export includes all matches. Similarity describes language and indexing. Read the papers to evaluate their conclusions.

The desktop edition also offers nested collections, advanced bibliography styles, annotation, PDF retrieval, browser and Word integration, shared libraries and Drive backups. The desktop database remains on the desktop.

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

Set `CHROME_BIN` if Chrome is outside the standard Linux paths. The smoke test serves the distribution under `/ReviewHunter/` and tests browser storage, imports, offline operation, all eleven views, a mobile viewport and two-way sync using simulated Google responses. Do not serve the repository root. The build copies only allowlisted assets to `dist/`. The GitHub Pages source must be **GitHub Actions**. The workflow can also be started manually on `main` to redeploy.
