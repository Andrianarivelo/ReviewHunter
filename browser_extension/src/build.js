/**
 * Which connector code is really running, and how a half-updated connector finishes its update.
 *
 * The problem (reproduced in a real Chromium, tools/extension_update_e2e.py): the connector is loaded
 * "unpacked" from ReviewHunter's folder, so an update of ReviewHunter replaces its files on disk.
 *   - Pages (popup, options) are read from disk each time: new at once.
 *   - After a browser restart the manifest is read again too: the version shown is the new one.
 *   - But the browser keeps running the background script it stored when the connector was loaded.
 * So the popup of 1.5.0 talked to the background of 1.4.2, with the manifest saying 1.5.0 everywhere:
 * comparing manifest versions cannot see it. Reported 2026-12-14: the old background kept asking port
 * 8765 (held by another program) although ReviewHunter had started on 8767.
 *
 * The remedy: BUILD is written in the code itself, so each script knows what it is.
 *   - The background compares its BUILD with the manifest on disk when it wakes up (isStale).
 *   - The popup compares its own BUILD (fresh from disk) with the one the background reports.
 * A difference means the background is old: chrome.runtime.reload() loads everything again (settings
 * are kept). reloadOnce() allows two reloads per target version at most, so a mistake can never loop.
 *
 * BUILD must equal "version" in manifest.json: tests/test_ports.py checks it.
 *
 * @module build
 */

// Firefox and Safari: their promise-based `browser.*` API; Chrome and Edge: `chrome.*` (also promises in MV3).
const chrome = globalThis.browser ?? globalThis.chrome;

/** Version of this code. Change it together with "version" in manifest.json. */
export const BUILD = "1.5.2";

/** chrome.storage.local key: the reloads done to finish an update ({target, at, tries}). */
const RELOAD_KEY = "updateReload";
/** A second reload for the same version is allowed after this long (ms): the first one may have failed. */
const RELOAD_RETRY_AFTER = 5 * 60 * 1000;
/** Never more reloads than this for one target version. */
const RELOAD_MAX_TRIES = 2;

/**
 * Version in the manifest file on disk now (not the one the browser loaded).
 *
 * @returns {Promise<string>} Version, or "" when it cannot be read.
 */
export async function diskVersion() {
  try {
    const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    return String((await res.json()).version || "");
  } catch (_) {
    return "";
  }
}

/**
 * Is the running background script older than the files on disk?
 *
 * @param {string} [running]  BUILD of the script that asks (the background passes nothing: its own).
 * @returns {Promise<{stale: boolean, target: string}>} target: the version on disk.
 */
export async function isStale(running = BUILD) {
  const target = await diskVersion();
  return { stale: !!target && target !== running, target };
}

/**
 * Reload the connector to finish an update: once per target version, and a second and last time if the
 * first try is older than five minutes. The record is in storage.local, which survives the reload.
 *
 * @param {string} target  Version the reload should bring.
 * @param {{delay?: number}} [opts]  delay: wait before reloading (ms), so a message can be read.
 * @returns {Promise<boolean>} true when a reload was started; false when it was already tried.
 */
export async function reloadOnce(target, opts = {}) {
  const stored = await chrome.storage.local.get(RELOAD_KEY).catch(() => ({}));
  const last = stored[RELOAD_KEY];
  const tries = last && last.target === target ? last.tries || 1 : 0;
  if (tries >= RELOAD_MAX_TRIES || (tries && Date.now() - last.at < RELOAD_RETRY_AFTER)) return false;
  await chrome.storage.local.set({ [RELOAD_KEY]: { target, at: Date.now(), tries: tries + 1 } });
  setTimeout(() => chrome.runtime.reload(), opts.delay || 0);
  return true;
}
