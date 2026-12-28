# ReviewHunter for Android

[Download the signed APK](https://github.com/Andrianarivelo/ReviewHunter/releases/download/android-v1.1.0/ReviewHunter.apk) · [Release and checksum](https://github.com/Andrianarivelo/ReviewHunter/releases/tag/android-v1.1.0)

Install on Android 9 or later with an up-to-date Android System WebView. Open the APK in Files and, if prompted, allow that app to install it. For updates, install over the existing copy to keep your data.

<p>
  <img src="screenshots/library.png" width="31%" alt="Sample library and paper search">
  <img src="screenshots/overview.png" width="31%" alt="Insights overview and publication timeline">
  <img src="screenshots/drive.png" width="31%" alt="Pairing through Google Drive">
</p>

## Start reading

- Tap **ReviewHunter** to switch between the sample, **My library** and **Drive & files**. A bookmark on a sample paper saves a copy to My library.
- Tap **+** to add a PDF, BibTeX, RIS, CSV or JSON file, look up a DOI, or enter a reference. Share a DOI link from another Android app to prefill the lookup. Review it before submitting to Crossref.
- Open a paper to read its PDF, save a copy, copy its reference, find similar papers, or edit notes and collections. Separate multiple collections with semicolons.
- Tap **Insights** to explore all 15 analyses, including Knowledge map, Synthesis, Hidden links and Reading guide. Tap chart elements to see supporting papers. Export data as CSV or JSON and supported plots as PNG.
- Use the settings button for dark mode or to export My library. To move personal papers from the browser, export JSON there and import it here. Keep a separate copy of the PDFs. Clearing app data or uninstalling removes local papers.

My library and the sample work offline from the first launch. The app bundles the [web library](../pages/README.md), PDF.js, fonts and analysis workers. Your personal library lives in this app's private storage, separate from Chrome. Word integration, PDF annotation, automatic PDF retrieval, Zotero sync, shared-library administration and backups remain desktop features.

## Sync without a computer

Start from an existing private ReviewHunter Web library. Your local **My library** stays separate.

**With a file, no API setup required**

1. Download `ReviewHunter-web-v1.json.gz` from your private ReviewHunter Web folder in Drive or use a prepared `ReviewHunter-phone.json.gz` copy. Keep the file compressed and private. The original snapshot includes a desktop signing key.
2. On Android tap **Drive → Open library file**. On the [website](https://andrianarivelo.com/ReviewHunter/#drive) tap **Open library file**. Choose the same file in both. The app reads it locally. A paper with an existing PDF opens its Drive link or searches Drive by filename. Use the Google account that owns the library.
3. Edit on either device. In its Drive panel tap **Export changes** and save the JSON file in Downloads or private Drive. In the other app open the same library, tap **Merge changes** and choose that JSON. Repeat in either direction. Repeating a transfer skips changes already present.
4. Reopen the original library file after restarting. Encrypted changes stay in this app or browser profile. Export them regularly, especially before clearing site data or uninstalling. A manual exchange never updates the original file automatically.

**With Google Drive**

1. If both apps already connect to the same Drive API library, choose **Use Web + Android sync** in each Drive panel. Otherwise on Android tap **Drive → Connect through web app**. Note the six digits and tap **Open web app**. Keep the Android app open in the background.
2. Use Chrome with your paired browser profile. If unpaired, use the public Web application client ID from the same Google Cloud project, choose **Google Drive API** and sign in. See [Google client setup](../pages/README.md#desktop-sync). Never provide a client secret or refresh token.
3. In the browser tap **Use Web + Android sync** if needed, enter the six digits from your app, tap **Allow temporary access**, then **Return to Android** within two minutes. Use only a request you started on this phone. If the browser blocks returning to the app, use Chrome.
4. Both apps check for changes once a minute while visible and on return. **Check now** refreshes immediately. A browser handoff lasts for the remaining Google session, up to an hour. Repeat the connection after expiration or an app restart. Previously paired devices can still reconnect automatically.

These modes sync edits between web and Android independently of desktop. Changes never overwrite the desktop snapshot or enter its inbox. To move file edits to automatic sync, export the changes first, connect the same Drive library, enable Web + Android and merge the exported file once. See [how changes are stored](../pages/README.md#web-and-android).

## Connect your existing Google Drive library

1. On desktop, open **Settings → Google Drive & Backup**. Connect **Google Drive API** if needed, then select **Web library → Pair a phone**. This uses the same web sync settings and private Drive folder as the website.
2. On Android, open **Drive → Scan QR code**. Allow camera access and center the desktop code. Without a camera, use **Copy private link** on desktop and **Paste a pairing link** in the app. Treat that link like a password.
3. Check the paper count. The app reconnects automatically. It checks Drive every minute while visible and when you return. **Drive → Check now** refreshes immediately. A network connection is required to open the desktop library, read its PDFs and submit edits. The desktop can be offline while you read its last published snapshot.
4. Edits go to Drive immediately. Run ReviewHunter on the computer to confirm changes and publish the next snapshot. Pending previews last for the current session. Resolve conflicts in **Web library** on desktop. To switch temporarily to local papers, tap **ReviewHunter → My library**.

For **Google Drive for desktop** folder mode, first make the private ReviewHunter Web folder available through a local sync provider. Use **Drive → Other connection options → Open synced folder**. The provider must support Android folder access, reading and creating documents. Select the folder again after restarting. The temporary Android connection requires the Google Drive API mode. See the [sync guide](../pages/README.md#desktop-sync) for scopes and size limits.

QR decoding happens on the device. Pairing uses the existing desktop grant scoped to files created by ReviewHunter in Google Drive. The app stores the pairing encrypted using Android Keystore and keeps short-lived access tokens and desktop content in memory. It saves only pending receipt IDs for tracking edits between sessions. **Unpair this phone** removes the saved grant. **Disconnect** in the desktop Google Drive API panel revokes the grant for all paired devices. Android system backups are disabled. The app requests camera access for scanning and uses Android file pickers for imports, exports and folders.

## Build and test

Clone the repository with Git. The desktop installer archives omit the Android and Pages sources. Use a Linux shell with Node 22.12+, Chromium, JDK 17, zip and the Android SDK packages `platforms;android-35` and `build-tools;35.0.1`. Set `ANDROID_HOME` and `JAVA_HOME`. From the repository root run

```sh
npm --prefix pages ci --ignore-scripts
npm --prefix android ci --ignore-scripts
npm --prefix pages test
npm --prefix android run build
npm --prefix android test
npm --prefix pages run smoke
```

Set `CHROME_BIN` if Chromium is outside the standard Linux paths. The mobile tests use the packaged assets, a simulated Android bridge and simulated Google endpoints. They exercise the desktop QR encoder, pairing and reconnection, document and folder access, signed edits, receipts, unpairing, local persistence, PDF reading, all Insights views and exports. They also exchange encrypted changes between isolated browser and Android contexts and test a temporary browser connection.

For your own builds use a private PKCS12 key with alias `reviewhunter` or set `RH_ALIAS`. Keep the keystore and its password outside the repository. Use the same password for the key and store. Set `RH_KEYSTORE` to an absolute path, then run

```sh
read -rs -p "Keystore password " RH_STORE_PASS
export RH_STORE_PASS
./android/build.sh
unset RH_STORE_PASS
adb install -r android/build/ReviewHunter.apk
```

The script compiles Java and resources, packages only the runtime assets, aligns and signs the APK, verifies its signature and writes `ReviewHunter.apk.sha256`. For an update, increment the version code and version name in AndroidManifest.xml and sign with the same key. Publish Android tags as `android-vX.Y.Z` with `--latest=false` to keep the default GitHub release links pointed at desktop installers.

The official package is `com.andrianarivelo.reviewhunter`. Its signing certificate SHA-256 fingerprint is `AA:8C:26:0D:08:F3:E6:70:16:8A:8D:07:32:10:FC:EF:A9:B6:E6:E2:F3:E6:08:03:C9:68:BE:44:BC:FC:53:90`.
