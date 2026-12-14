# ReviewHunter Connector (Chrome, Edge, Brave, Firefox, Safari)

Save references, and their PDFs, from any web page into your local ReviewHunter
library, like the Zotero Connector. Manifest V3, plain JavaScript ES modules, no
build step.

## Why it exists

Closed-access publishers (ScienceDirect, Wiley, IEEE, ...) refuse PDF downloads
from the ReviewHunter server (HTTP 403, bot protection) even when you have
institutional access. Your browser has the session cookies, so the extension
downloads the PDF **inside the browser** and uploads the bytes to ReviewHunter,
attaching them to the existing item (matched by DOI) or to a new one.

## Install (Chrome, Edge, Brave, Vivaldi)

1. Start ReviewHunter from its desktop shortcut (the connector talks to
   `http://127.0.0.1:8765`, and finds ReviewHunter by itself on 8767-8774 when another program uses 8765).
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select this folder: `D:\Apps\ReviewHunter\browser_extension`.
5. Pin the ReviewHunter button (puzzle icon, then the pin).
6. Optional: open the extension **Options** to change the server address, the
   default collection and the default toggles.

Updates finish by themselves (1.4.1): Chrome keeps running the previous background script and
permissions of an unpacked extension until it is reloaded, so the popup compares the manifest on
disk with the loaded one and reloads the connector when they differ (settings are kept; click the
button again). Before 1.4.1 this showed "unknown message startApp": click the reload arrow on the
extension card in `chrome://extensions` once. Real-browser test: `tools/extension_update_e2e.py`.

After a browser restart the half update is harder to see (1.5.1): Chrome reads the new manifest, so
both versions agree, yet it still runs the background script it stored before the update. Seen as
"It could not be started: Not found" while ReviewHunter was running on port 8767: the old background
only knew port 8765. Each script now carries its own version (`src/build.js`, equal to the manifest
version, checked by `tests/test_ports.py`): the background compares it with the manifest on disk
when it wakes up, the popup compares its own with the one the background reports, and either one
reloads the connector, once per version. Same test, second scenario.

## Install in Firefox or Safari (1.4)

One source, one manifest per browser: `python tools/build_extensions.py` writes
`dist/connectors/firefox/`, `ReviewHunter-Firefox.xpi` and `dist/connectors/safari/`. Every module
reads its API through `const chrome = globalThis.browser ?? globalThis.chrome;`, so the same code runs
on Chrome's `chrome.*` and on the promise-based `browser.*` of Firefox and Safari.

* **Firefox 140+**: double-click **ReviewHunter for Firefox** (Start menu or Applications >
  ReviewHunter Add-ons), or Settings > Browser Connector > *Add to Firefox*. It downloads the
  release's `.xpi` and Firefox asks *Add ReviewHunter Connector?*. Firefox keeps only add-ons signed
  by Mozilla: when the release has no signed build, `about:debugging` opens to load the locally built
  one until Firefox restarts (path copied). Signing: `tools/sign_firefox.py` (AMO API key, free, the
  add-on is not listed in the store), run by the `connectors` workflow when the secrets exist.
  Starting ReviewHunter works as in Chrome: the native-messaging helper is also registered for
  Firefox (`allowed_extensions: connector@reviewhunter.app`). Real-browser test:
  `tools/extension_firefox_e2e.py`.
* **Safari 17+ (macOS)**: double-click **ReviewHunter for Safari**. It installs the
  *ReviewHunter Connector* app (built by the `connectors` workflow with Apple's
  `safari-web-extension-converter`) in `~/Applications` and opens it; tick it in Safari > Settings >
  Extensions and allow it on all websites. Built without an Apple Developer ID, so Safari lists it
  only with Develop > **Allow Unsigned Extensions** (Safari > Settings > Advanced > *Show features for
  web developers*), which Safari resets when it quits. Safari's native messaging only reaches the
  wrapper app, so the connector starts ReviewHunter by opening `reviewhunter://start`.

## Starting ReviewHunter from the browser (1.3)

You do not need to start ReviewHunter first: when it is not running, the popup starts it
through ReviewHunter's native-messaging helper (`org.reviewhunter.launcher`, registered by
ReviewHunter for Chrome, Edge, Brave and Chromium at install and at every launch). The
helper only accepts this extension, recognised by its ID: for an unpacked extension Chrome
derives it from the folder path, which ReviewHunter computes the same way; a connector loaded
from another folder is trusted once it has talked to the app page. There is deliberately no
`key` in `manifest.json` (a key would turn an update into a second, separate extension).
**Open in ReviewHunter** and the library button open the app in the current window,
reusing an open app tab. Updating from 1.2: click Reload on the extension card, then open
ReviewHunter once from its shortcut. Real-browser test: `tools/extension_launch_e2e.py`.

## Using it

| Where you are | What happens |
| --- | --- |
| Article page (ScienceDirect, Springer, Nature, Wiley, PubMed, PMC, arXiv, bioRxiv, IEEE, JSTOR...) | Popup shows the item, type, authors, DOI and whether it is already in the library. **Save** stores metadata, then downloads the PDF with your session and attaches it. |
| Search results (Google Scholar, PubMed, CrossRef) or any page listing 2+ DOIs | Checkbox list; selected entries are saved (identifier-only entries are resolved by the server). |
| A web PDF tab | Choose a collection and click **Save PDF**. ReviewHunter identifies the document and attaches it to its matching reference. If an earlier save could not get its PDF, the popup proposes **Attach** to that item. |
| A local PDF tab | Click **Save PDF** if the browser grants file access. Otherwise click **Choose PDF file**, select the PDF, choose a collection and click **Import PDF**. Both routes import the full document. |
| Any other page | Saved as a web page (optional HTML snapshot, see Options). |

- New collection while saving (1.5): open *Collection*, type a name that does not exist and press
  **Enter** (*Create "name"*, top level), or click **New collection...** to choose where it goes
  (top level or inside another collection). An existing collection of that name at that place is
  selected instead of creating a twin. The paper, PDF or web page is then saved into it as usual.
- Keyboard: **Ctrl+Shift+Y** (macOS: Cmd+Shift+Y) opens the popup, **Enter** saves.
  Change it at `chrome://extensions/shortcuts`.
- To enable direct local PDF saving in Chrome, Edge, or Brave, right-click the ReviewHunter icon,
  open **Manage extension**, and turn on **Allow access to file URLs**. The file picker works
  with this setting off.
- Right-click menus: *Save page*, *Save link* (DOI / arXiv / PubMed links are
  resolved, `.pdf` links are downloaded in the browser and imported),
  *Add selection as identifiers*.
- The badge shows how many references were detected on the tab; a grey icon
  means ReviewHunter is not running (checked at most every 20 s).
- **Saved indicator**: when the reference on the tab is already in your library
  the badge shows a check mark, **green** when its PDF is attached, **amber**
  when the PDF is still missing (hover the button for the title). The popup
  shows the same state (*Saved · PDF* / *Saved · no PDF*).
- **Verified result**: after a save, the popup asks ReviewHunter what was really
  stored and shows a banner: *Saved with its PDF* (collection and file size),
  *Saved without PDF*, *Saved, PDF on its way* (waiting for a human check) or an
  error. Saves finished in the background (context menu, auto attach) raise a
  desktop notification after the same server check.

## How the PDF is obtained

For each candidate PDF URL (publisher endpoint, `citation_pdf_url`, links on the
page, open-access URL returned by the server), best first:

1. **page**: `fetch()` runs inside the article tab, so it is a same-origin
   request with your cookies and passes bot checks. Bytes are pulled out of the
   tab in 4 MB base64 chunks.
2. **extension**: `fetch()` from the service worker with `credentials: "include"`
   (host permissions bypass CORS).
3. **interstitial**: if 1 or 2 returned HTML (e.g. ScienceDirect's "redirecting
   to your PDF" page), the real link is read from its meta refresh, JavaScript
   redirect, viewer iframe or JSON, and 1 and 2 are retried once. Plain links
   inside the HTML are ignored so a login page linking to some help PDF is never
   attached.
4. **background tab** (last resort, can be disabled in Options): the URL is
   opened in an inactive tab, the extension waits for Chrome's PDF viewer, reads
   the bytes and closes the tab.

5. **Sci-Hub / SciDB** (Options: *Try Sci-Hub and SciDB*, on by default, needs a
   DOI): the mirrors configured in ReviewHunter (`/connector/pdf-sources`, env
   `REVIEWHUNTER_SCIHUB_MIRRORS` / `REVIEWHUNTER_SCIDB_BASES`) are fetched with
   the browser session; an article page is parsed for its PDF viewer. Aliases
   redirecting to a mirror already tried are skipped.
   - If a mirror shows a **human check** (ALTCHA "are you a robot?", DDoS-Guard,
     "Antibot" page), it is **never solved automatically**: the page opens in a
     new background tab, you complete the check, and the extension attaches the
     PDF as soon as the article appears (re-checked every 3 s for 5 min), then
     notifies you.
   - **Auto attach**: opening a Sci-Hub / SciDB article page for a DOI that is in
     your library without a PDF attaches that PDF automatically.

6. **Hand-off from the app** (Options: *Fetch PDFs the ReviewHunter app could not
   download*, on by default): when "Find PDF" fails in the app, the server builds a
   plan (open-access copies behind a JavaScript check, PubMed Central, publisher
   PDFs needing your institutional session, Sci-Hub proxies whose PDF host wants
   the article page as Referer, SciDB pages behind DDoS-Guard). The app page posts
   it to this extension through a content script (`src/bridge/app_bridge.js`, only
   on the ReviewHunter address) and the extension also polls `/connector/handoffs`
   once a minute. Each step is fetched from the service worker or **from a
   background tab showing the source page** (same cookies and Referer as a click
   there; Cloudflare / DDoS-Guard checks clear on their own, the tab waits up to
   40 s). Human checks open for you as in 5. Progress is reported to the server
   (`/connector/handoffs/{id}/status`) and shown as toasts in the app.

Bytes are uploaded only if they start with `%PDF-` and are at most 200 MB (the
server checks the same). If everything fails the popup says so, and the item is
remembered for 24 h: open the PDF yourself and click the button to attach it.

## Permissions, and why

| Permission | Reason |
| --- | --- |
| `activeTab`, `scripting` | Read citation metadata from the page you are on and run the in-page PDF download. |
| `tabs` | Badge per tab, PDF-tab detection, last-resort background tab, focusing the ReviewHunter window. |
| `storage` | Settings, last collection, pending PDF attachments (session only). |
| `contextMenus` | Right-click save actions. |
| `notifications` | "PDF saved" confirmation for saves that finish outside the popup (auto attach, context menu, hand-off). |
| `alarms` | Poll `/connector/handoffs` once a minute so a hand-off made while the app tab was closed is still run. |
| content script on `127.0.0.1` / `localhost`, ports 8765 and 8767-8774 | The app page hands failed downloads to the extension through `window.postMessage`; nothing else is read from the page. The extra ports are where ReviewHunter goes when another program uses 8765. |
| `http://127.0.0.1/*`, `http://localhost/*` | Talk to the local ReviewHunter server. |
| `<all_urls>` | Download PDFs **with your browser session** from whichever publisher hosts them (this is what makes closed-access downloads work), and count references for the badge. |

Nothing is sent anywhere except your own ReviewHunter server. The server only
accepts state-changing requests from extension origins (or no Origin), so web
pages cannot write to your library.

## Files

```
manifest.json
icons/                 icon-{16,32,48,128}.png and grey variants (offline)
src/background.js      service worker: messages, save ports, badge, context menus
src/api.js             ReviewHunter connector API client
src/settings.js        settings, pending attachments, ping cache
src/core/detect.js     injects the extractor into a tab (dynamic import in the isolated world)
src/core/pdf.js        in-browser PDF acquisition strategies
src/core/save.js       save orchestration with a progress checklist
src/core/shadow.js     Sci-Hub / SciDB fallback in the browser (walls detected, never solved)
src/core/handoff.js    runs the plans the app hands over (worker fetch, page-context fetch from a background tab)
src/bridge/app_bridge.js  content script on the ReviewHunter page: relays hand-offs, announces the version
src/extract/           translator-lite: meta tags, JSON-LD, COinS, DOI discovery, site rules, multi-item pages
src/shared/identifiers.js  DOI / arXiv / PMID / PII helpers, interstitial parser, %PDF- check
src/popup/, src/options/, src/ui/common.css   user interface
tools/make_icons.py    regenerates the icons (Pillow)
test/                  browser harnesses, fixtures, API smoke test
```

## Tests

```bash
# Extractor + helpers (105 assertions), PDF acquisition (11), Sci-Hub / SciDB fallback (8)
.venv/Scripts/python.exe browser_extension/test/serve.py 8799
#   open http://127.0.0.1:8799/test/test.html
#   open http://127.0.0.1:8799/test/pdf_test.html
#   open http://127.0.0.1:8799/test/shadow_test.html  (fake mirrors: wall, alias, article page)
#   open http://127.0.0.1:8799/test/handoff_test.html (hand-off runner: direct PDF, Referer, DDoS-Guard clearing, human check, block page)
# Headless run of all four pages: tools/ui_snapshot.py --url <page> --step "JSON.stringify(window.__results)"
# Real Chrome with the extension loaded (hand-off end to end): .venv/Scripts/python.exe tools/extension_e2e.py --server http://127.0.0.1:8785
#   open http://127.0.0.1:8799/test/popup_preview.html   (visual check of popup states, mocked chrome API)
#        ?s=scihub-wall,saved-pdf,progress,progress-watch  for the saved / verified states

# Connector API exactly as the extension calls it (use a throwaway library, not your real one)
REVIEWHUNTER_HOME=/tmp/rh-test REVIEWHUNTER_PORT=8785 .venv/Scripts/python.exe run.py -- --no-browser --port 8785 --no-https
.venv/Scripts/python.exe browser_extension/test/api_smoke.py http://127.0.0.1:8785
```

## Known limitations

- **Web filters** (FortiClient Web Filter, corporate proxies, DNS blocking) can
  intercept Sci-Hub / SciDB with an untrusted certificate or refuse to resolve
  them. Neither the extension nor the server bypasses that: the popup and the
  app report it ("certificate not trusted", "domain does not resolve").

- Sites that show a CAPTCHA or "verify you are human" page (Cloudflare, some
  JSTOR / Wiley flows) cannot be passed automatically. Solve it in a tab, open
  the PDF, then use **Save PDF / Attach**.
- If Chrome is set to *Download PDFs* instead of opening them
  (`chrome://settings/content/pdfDocuments`), the background-tab strategy cannot
  read the file.
- IEEE Xplore `stamp.jsp` pages wrap the PDF in an iframe; the extension targets
  `getPDF.jsp` directly, which works only with an active IEEE subscription.
- Cookie rules for requests sent by the service worker depend on Chrome's
  third-party cookie settings; the in-page strategy is not affected.
- *Save PDF* without DOI and *Save link* on `.pdf` links use the server's PDF
  import, which ignores tags and notes (the collection is applied).
- Site markup changes (Google Scholar, PubMed) can break the multi-item readers;
  generic metadata readers keep working.
