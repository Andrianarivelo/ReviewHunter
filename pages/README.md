# ReviewHunter for GitHub Pages

[Open ReviewHunter](https://andrianarivelo.com/ReviewHunter/) in a modern browser. The first visit opens a sample library. Choose **Sample library → My library** for your own space, or use **Add papers**. Adding papers switches to My library. The sample and personal papers remain separate.

## Your library

Use the sun or moon to switch themes. In **Library settings → Appearance**, choose **System** to follow the device. Changing appearance leaves the library and sync state intact.

- Import BibTeX, RIS, JSON (including CSL JSON), PDF or CSV. CSV needs a `title` column. Optional columns include `authors`, `year`, `journal`, `doi`, `abstract`, `keywords`, `collections` and `note`. Separate names and collection labels with semicolons. Duplicate DOIs and matching title/year combinations are skipped.
- DOI lookup sends the requested identifier to Crossref. It requires a connection. Local PDF extraction uses PDF.js. Image-only scans need OCR. Verify the title and authors after import.
- Open a paper to edit it, write notes, copy the reference or see the PDF. Choose **Library settings → Export JSON** for a portable copy of metadata, notes and extracted text. Retain the original PDF files separately.
- IndexedDB storage belongs to this browser profile and site origin. Other scripts served from that origin can access it, and a desktop pairing if this browser holds one. Clearing site data, private browsing or storage eviction can remove it. Desktop sync is optional and opens a separate library.
- The service worker caches only the built app and public sample. Let the first online visit finish caching before going offline. After a deployment an open tab reloads once by itself to use the new version (it waits while a dialog is open).

## Web and Android

You can work from a private Drive snapshot while the computer is off. Open [Library sync](https://andrianarivelo.com/ReviewHunter/#drive) and follow the [phone setup guide](../android/README.md#sync-without-a-computer).

- **Open library file** loads a private snapshot as **My library**. Existing local papers are kept separately. To restore the import on startup, enable **Keep an offline copy** on a private device. This stores one compressed AES-GCM encrypted copy in IndexedDB along with a non-exportable key. Scripts on the same origin can use that key. The offline copy excludes the desktop signing key and Google credentials. Use the refresh button to reload an updated file or **File & storage** to remove the offline copy. Reopening the original file also recovers edits from encrypted local storage. **Export changes** and **Merge changes** exchange a separate encrypted JSON file. Keep the base file private and retain it with your backups. The original snapshot contains the desktop signing key. An optional phone copy contains a separate derived key and private PDF file IDs.
- **Use Web + Android sync** works with the Google Drive API library. Turn it on separately in both connected apps. A browser can grant the Android app a temporary session after you verify six digits. Only a Google token scoped to `drive.file` can be handed off. The phone generates a non-exportable temporary private key. The browser receives the public key in a fragment, checks the code and sends the session encrypted in a package-specific Android intent. The token stays in memory. No refresh token or OAuth client secret goes to Android through this flow.
- Changes are AES-GCM encrypted with a separate key derived from the snapshot key. Anyone with the base file and changes can read them. In automatic mode each batch is a new `rh-mobile-*.json` file in the existing private folder. Keep these files. Each app reads missing batches independently of desktop updates. Network access is required for automatic mode. Each session loads the history, which can take longer for libraries with many new PDFs.
- Updates include additions, stars, notes, metadata, collections and removals. The apps merge independent fields and display skipped conflicts for manual review. Imports ignore previously seen change IDs. Each batch supports up to 100 papers and 16 MiB per PDF, subject to a 32 MiB encrypted record limit. Manual imports accept up to 128 MiB.
- These edits remain separate from desktop. Switching back to desktop sync changes the view and destination for future edits. It leaves Web + Android edits intact. To transfer manual edits to automatic sync, merge the changes file while connected in Web + Android mode. Both copies must use the same underlying library key.

## Desktop sync

**Use one desktop as the library owner.** It sends a private copy to Google Drive, receives edits from other devices and checks for changes every two minutes while running. The web app checks once a minute while visible and when you return to it. Google Drive may take longer to transfer files. You can read the last synced copy while the desktop is off. New web edits wait in Drive until the desktop runs again.

### Set up in one click

Everything is configured in the desktop app. The website needs no client ID, no connection type and no Google sign-in.

1. In the desktop app, open **Settings → Google Drive & Backup**. In the **Google Drive API** card, connect your Google account once (**Set up...** lists the steps). Publish the OAuth app as described there, otherwise Google ends the access after 7 days.
2. In **Web library**, click **Open my library online**. The desktop turns sync on, sends your papers to a private Drive folder and opens the website already connected. Your storage and backup choice (for example **Local only**) is not changed.
3. For a phone or another computer, click **Pair a phone** and scan the code with the camera.

Both paths open the pairing page (`pair.html`), which always loads from the network. It takes the code, makes sure the browser is not running an older cached copy of the site, then opens the library.

A paired browser reconnects by itself on every visit and keeps its access up to date. The current desktop publishes papers before uploading PDF copies, so you can read them during the first upload. **Sync now** in the Web library card forces an immediate check. **Back up to Drive** creates backups independently.

**What pairing shares.** The link and the QR code carry the Drive access of your desktop app: its OAuth client and a refresh token with the `drive.file` scope, which covers only the files ReviewHunter created in your Drive (web library, backups and PDF copies). Treat them like a password and use them only on your own devices. **Open my library online** hands the code to the new tab as a message between the two pages: it never appears in an address, so the browser history holds no trace of it. A **QR code or a copied link** carries the code in the part of the address after `#`, which browsers never send to a server. The website removes it from the address bar at once, but the browser history of that device keeps the address it first opened: delete that entry on a shared device. In both cases the code is kept in this browser's storage for this site. **Unpair this browser** deletes it. On desktop, **Google Drive API → Disconnect** cancels the access at Google for every paired browser and tells you if Google could not be reached (then remove ReviewHunter in your Google account permissions). After reconnecting the same Google account the library folder is reused, so nothing is uploaded twice. Click **Open my library online** again to pair.

### Connect by hand

Use this when the desktop only has a **Google Drive for desktop** folder (no linked account), or if you prefer a Google sign-in on the website. On desktop, click **Enable web sync** in the Web library card. On the website, open **Connect Drive → Connect by hand instead**.

| Desktop connection | Choose this on the website | Google access |
| --- | --- | --- |
| **Google Drive API** | Google Drive API | `drive.file` allows read and write access to files associated with the app. Create the desktop and web OAuth clients in **the same Google Cloud project**. This option limits access to app files. |
| **Google Drive for desktop** | Google Drive for desktop | Set the desktop folder to the **root of your private My Drive**. The web app needs `drive.readonly` to find desktop-created files, which grants read access to all of Drive. It also needs `drive.file` to create its own inbox for web edits. Google classifies broad Drive read access as a restricted scope. |
| A computer with the synced folder already mounted | Open a synced folder instead | In a browser with directory access, select the `ReviewHunter Web …` folder and allow read and write access. No web OAuth client needed. |

1. In [Google Cloud](https://console.cloud.google.com/apis/library/drive.googleapis.com), select your project and enable the **Google Drive API**. Set up **Google Auth Platform**. For personal use in testing, add your Google account under [Audience → Test users](https://console.cloud.google.com/auth/audience). Under **Data access**, enable the scopes in the table for your connection.
2. In [Clients](https://console.cloud.google.com/auth/clients), create an OAuth client of type **Web application**. Under **Authorized JavaScript origins** add `https://andrianarivelo.com` with no path or trailing slash. If you host your own copy, use the exact origin shown in the app. The web app uses a popup and needs no redirect URI.
3. Paste the **public client ID** ending in `.apps.googleusercontent.com` on the website, choose the connection and click **Connect with Google**. Allow popups and choose the same account. If several private libraries are found, select the folder shown on desktop.

With a manual connection the browser remembers your public client ID, connection type and pending receipt IDs. Google authorization stays in memory: reconnect after reloading or when the access token expires. **Disconnect** leaves your Google account signed in to Google and returns to your browser library. Revoke app access in your [Google account](https://myaccount.google.com/connections) if needed. On a shared computer, close any Drive PDF tabs and sign out of Google as well.

Site owners can optionally set the GitHub Actions **repository variable** `REVIEWHUNTER_GOOGLE_CLIENT_ID` to a public Web client ID and rerun **ReviewHunter Pages** to prefill the manual field. This value becomes public in the bundle.

### What changes in each direction

- All active papers, authors, dates, journals, abstracts, identifiers, stars, collection paths, keywords and tags feed the web view. The eleven Insights are recomputed on the device. Indexed text improves text-based views. PDFs open on demand.
- From the connected web library, add papers or PDFs, edit metadata, assign collections, star papers, write web notes and move papers to desktop Trash. A web note is a dedicated child note on desktop. Edits to that note return as plain text. Other notes, private annotations, unrelated attachments, credentials and settings stay outside the web copy. Existing desktop tags and subjects contribute to analysis separately from editable keywords. The separate browser **My library** stays local.
- The web app sends a signed change file when you save. Pending changes appear in the current tab. Wait for desktop confirmation before editing that paper again. Other devices receive confirmed changes on their next check. Keep both sync folders private. A person with access to the snapshot and inbox can submit edits.
- If the paper changed in the meantime, the desktop keeps its copy and saves the proposed change for review under **Web library**. A conflicting batch is rejected as a unit. Copy any wanted edits before choosing **Mark reviewed**. With Drive for desktop, local software cannot verify the cloud sharing permissions. Do not select a shared directory.
- Web imports allow up to 100 papers and a 32 MiB encoded change file at once, with up to 16 MiB per PDF. Use the desktop for larger files. The uncompressed snapshot limit is 128 MiB. If it is too large, pause sync, deselect indexed text and enable it again.
- **Pause** stops desktop updates. Pending web edits can still arrive and will be processed when resumed. Sync is separate from backups. The private `ReviewHunter Web …` folder holds the current compressed library and optional PDF copies. In folder mode, Google sign-in also creates `ReviewHunter Inbox …` at the My Drive root on the first edit. Previous PDF copies and signed change files remain in Drive, including after a paper is trashed. To retire a library, finish pending changes, pause, disconnect clients and remove its folders from Drive yourself.

### Troubleshooting

If the website says **This browser is no longer paired**, Google access was disconnected or has expired on desktop (after 7 days while the OAuth app is in Testing). Reconnect the account in the Google Drive API card, then click **Open my library online** again.

With a manual connection: if Google Drive shows **Connected** but Web library shows **Waiting for desktop**, open the desktop **Web library** card and enable it. The site checks every 15 seconds while this panel is open. **Folder found** means the web folder exists but its private library file is not available yet. Earlier desktop versions send PDF copies first. Keep the desktop app running and look for the latest PDF time on the web. **Check now** repeats the search without asking you to sign in again.

If sign-in fails, check the exact JavaScript origin, test user and Drive API project. For a missing library, verify that both sides use the same connection type and account, and the folder and files belong to you and are unshared. A standalone CSV export or a desktop backup cannot serve as a sync library. After changing Google accounts, disconnect the desktop API and explicitly enable web sync again. If a browser still shows the old interface, close older tabs and reopen the site after the service worker updates.

## What runs where

GitHub Pages serves static assets. GitHub Actions tests and redeploys them after changes to the site, shared app or workflow on `main`. A failed test prevents deployment. The site does not require a developer machine, scheduled job, API token or continuously running server. Computation happens when someone uses the app.

Overview, Timeline, Topic trends, Research connections, Similar papers, Authors and Journals use the same JavaScript aggregation on desktop and web. For Concepts, Words, Goals and Methodology, a dedicated worker runs the desktop analysis modules in self-hosted Pyodide. Each text analysis is capped at 2,000 papers, with an independent cap for comparisons. Counts, word patterns and inferred research aims need to be interpreted against the available text. A detected method is a cue to read the source.

Knowledge map, Synthesis, Hidden links and Reading guide train a small neural network in the browser, in a
Web Worker (`neural.js`, the same file on desktop and web), on at most 2,000 papers. The worker is part of the
offline cache: these views work without a connection.

### Reading the neural views

One network feeds the four views. It reads the title (counted three times), the keywords (three times) and the
first 2,400 characters of the abstract of each paper, as single words and two-word phrases; common English and
common abstract wording are left out. Terms seen in fewer than two papers (three above 400 papers) or in more
than half of them are ignored, and at most 4,000 terms are kept.

- **The network** is shallow: an input vector of 32 numbers per term, a hidden layer that averages the vectors
  of the terms shown, and one output per term. At each step 60 % of a paper's terms are shown and the network
  must guess the hidden ones against five random wrong terms (negative sampling, stochastic gradient descent).
  Terms start from the papers they occur in rather than from noise. One term per paper is set aside: training
  stops when guessing those stops improving, between 8 and 24 passes. A fixed seed makes the same selection
  give the same result. A paper's vector is the weighted average of its terms' vectors.
- [**Knowledge map**](https://andrianarivelo.com/ReviewHunter/#insights/map): the 12 nearest papers of each paper
  are found with half the network's similarity and half the similarity of shared rare terms (TF-IDF), then
  the papers are laid out so that neighbours stay close (UMAP's layout step). Themes are groups of close
  vectors (spherical k-means, 2 to 8 groups), named by the terms far more frequent inside than outside. Near
  neighbours are meaningful; distances between far regions are not.
- [**Synthesis**](https://andrianarivelo.com/ReviewHunter/#insights/synthesis): for each theme, sentences of the
  40 most typical abstracts are placed in the same space and the closest to the theme's centre are quoted, one
  per paper, with a preference for sentences that state a finding over sentences that announce an aim. The
  text is the authors'. A quoted sentence is typical wording, not a verified conclusion.
- [**Hidden links**](https://andrianarivelo.com/ReviewHunter/#insights/gaps): concepts are the keywords (plus
  recurring title phrases when keywords are few) held by 1 % to 30 % of the papers. British and American
  spellings are one term, and two phrases cut from one longer name ("ventral tegmental", "tegmental area") that
  share 70 % of their papers are one concept. Candidate pairs never share a paper but share at least one
  bridging concept. They are ranked by ln(papers of A × papers of C) + 4 ×
  closeness, where closeness is the cosine between the mean paper vectors of the two concepts. Absent from
  your selection does not mean absent from the literature: search a database before calling it a gap.
- [**Reading guide**](https://andrianarivelo.com/ReviewHunter/#insights/guide): the route visits the paper closest
  to each theme's centre, from the largest theme to the nearest unvisited one. A bridge has at least two of
  its 12 nearest papers in another theme. A paper stands apart when its nearest papers are the least similar
  to it. Typical means central in wording; quality is not assessed.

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
