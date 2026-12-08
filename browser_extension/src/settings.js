/**
 * Extension settings stored in chrome.storage.local, plus the small pieces of
 * session state kept in chrome.storage.session (pending PDF attachments, ping cache).
 *
 * @module settings
 */


// Firefox and Safari: their promise-based `browser.*` API; Chrome and Edge: `chrome.*` (also promises in MV3).
const chrome = globalThis.browser ?? globalThis.chrome;

/**
 * ReviewHunter's default port, and where it goes when another program already uses it: the preferred
 * port P, then P+2 ... P+9 (8765, then 8767-8774; 8766 is the Word add-in). Same list as
 * doi_hunter_web/ports.py (FALLBACK_OFFSETS), kept in step by tests/test_ports.py.
 */
export const DEFAULT_PORT = 8765;
export const FALLBACK_OFFSETS = Object.freeze([2, 3, 4, 5, 6, 7, 8, 9]);

/**
 * Ports ReviewHunter may use when it prefers `preferred`, in the order it tries them.
 *
 * @param {number} [preferred]  Preferred port.
 * @returns {number[]} Candidate ports.
 */
export function candidatePorts(preferred = DEFAULT_PORT) {
  return [preferred, ...FALLBACK_OFFSETS.map((d) => preferred + d)].filter((p) => p > 0 && p < 65536);
}

/** Default values for every user setting. */
export const DEFAULTS = Object.freeze({
  serverUrl: "http://127.0.0.1:8765",
  defaultCollectionId: null,
  lastCollectionId: null,
  attachPdf: true,
  improveMetadata: true,
  saveSnapshot: false,
  useBackgroundTab: true,
  // Same sources as the ReviewHunter app (Sci-Hub, SciDB), fetched with the browser session when the
  // publisher PDF is not reachable. Human checks are never automated: the page is opened for the user.
  useShadowLibraries: true,
  // Fetch, with the browser session, the PDFs the ReviewHunter server could not download
  // (asked live by the app page, and polled once a minute).
  acceptHandoffs: true,
});

/** Storage key of the address where ReviewHunter was last found, when it differs from the configured one. */
const ACTIVE_KEY = "activeServerUrl";

/**
 * Read all settings merged over defaults.
 *
 * `serverUrl` is the address to use now: the configured one, or the fallback port where ReviewHunter
 * was found when another program holds the configured port. `configuredServerUrl` is what the user set
 * (Options page). Every module reads the address through here, so all of them follow a move.
 *
 * @returns {Promise<typeof DEFAULTS & {configuredServerUrl: string}>} Settings object.
 */
export async function getSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(DEFAULTS), ACTIVE_KEY]);
  const merged = { ...DEFAULTS, ...stored };
  delete merged[ACTIVE_KEY];
  merged.configuredServerUrl = normalizeServerUrl(merged.serverUrl);
  merged.serverUrl = effectiveServerUrl(merged.configuredServerUrl, stored[ACTIVE_KEY]);
  return merged;
}

/**
 * Persist a subset of settings. A new configured address forgets where ReviewHunter was found before.
 *
 * @param {Partial<typeof DEFAULTS>} patch  Keys to write.
 * @returns {Promise<void>}
 */
export async function setSettings(patch) {
  if (patch.serverUrl !== undefined) {
    patch = { ...patch, serverUrl: normalizeServerUrl(patch.serverUrl) };
    await chrome.storage.local.remove(ACTIVE_KEY);
  }
  await chrome.storage.local.set(patch);
}

/**
 * Addresses where ReviewHunter may be, in preference order, when the configured address is on this
 * computer (127.0.0.1 / localhost over http). Empty for a remote or https address: never second-guessed.
 *
 * @param {string} configured  Configured address.
 * @returns {string[]} Candidate addresses (the configured one first).
 */
export function discoveryCandidates(configured) {
  let u;
  try {
    u = new URL(normalizeServerUrl(configured));
  } catch (_) {
    return [];
  }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(u.hostname) || u.pathname !== "/") return [];
  return candidatePorts(Number(u.port || 80)).map((p) => `http://${u.hostname}:${p}`);
}

/**
 * The address to use: the remembered one if it is a candidate of the configured address, else the configured.
 *
 * @param {string} configured  Configured address (normalised).
 * @param {string} [active]    Where ReviewHunter was last found.
 * @returns {string} Address.
 */
export function effectiveServerUrl(configured, active) {
  if (!active) return configured;
  const a = normalizeServerUrl(active);
  return discoveryCandidates(configured).includes(a) ? a : configured;
}

/**
 * Remember where ReviewHunter really is (only one of the configured address's candidates is accepted).
 *
 * @param {string} [url]  Address found, or empty to go back to the configured one.
 * @returns {Promise<boolean>} true when the stored address changed.
 */
export async function setActiveServerUrl(url) {
  const stored = await chrome.storage.local.get(["serverUrl", ACTIVE_KEY]);
  const configured = normalizeServerUrl(stored.serverUrl || DEFAULTS.serverUrl);
  const next = url ? normalizeServerUrl(url) : "";
  const before = stored[ACTIVE_KEY] || "";
  if (!next || next === configured || !discoveryCandidates(configured).includes(next)) {
    if (before) await chrome.storage.local.remove(ACTIVE_KEY);
    return !!before;
  }
  if (next !== before) await chrome.storage.local.set({ [ACTIVE_KEY]: next });
  return next !== before;
}

/**
 * Normalise a server URL typed by the user ("127.0.0.1:8765/" -> "http://127.0.0.1:8765").
 *
 * @param {string} url  Raw URL.
 * @returns {string} URL with scheme and without trailing slash.
 */
export function normalizeServerUrl(url) {
  let s = String(url || DEFAULTS.serverUrl).trim();
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, "");
}

/** Pending attachments older than this are forgotten (ms). */
const PENDING_TTL = 24 * 3600 * 1000;

/**
 * @typedef {object} PendingAttachment
 * @property {number} itemId   ReviewHunter item id waiting for a PDF.
 * @property {string} title    Item title (shown in the popup).
 * @property {string} [doi]    DOI, used to match a PDF tab.
 * @property {string[]} urls   PDF URLs that failed (host/path used for matching).
 * @property {number} at       Timestamp.
 */

/**
 * List pending attachments (items saved without their PDF), newest first.
 *
 * @returns {Promise<PendingAttachment[]>} Pending entries still within TTL.
 */
export async function getPending() {
  const { pending = [] } = await chrome.storage.session.get("pending");
  return pending.filter((p) => Date.now() - p.at < PENDING_TTL).sort((a, b) => b.at - a.at);
}

/**
 * Remember that an item still needs its PDF.
 *
 * @param {PendingAttachment} entry  Entry (replaces an existing one with the same itemId).
 * @returns {Promise<void>}
 */
export async function addPending(entry) {
  const list = (await getPending()).filter((p) => p.itemId !== entry.itemId);
  list.unshift({ ...entry, at: Date.now() });
  await chrome.storage.session.set({ pending: list.slice(0, 20) });
}

/**
 * Forget a pending attachment (after success or when dismissed).
 *
 * @param {number} itemId  Item id.
 * @returns {Promise<void>}
 */
export async function removePending(itemId) {
  const list = (await getPending()).filter((p) => p.itemId !== itemId);
  await chrome.storage.session.set({ pending: list });
}

/**
 * Score how well a PDF tab matches a pending entry (0 = no match).
 *
 * @param {PendingAttachment} entry  Pending entry.
 * @param {string} pdfUrl            URL of the PDF tab.
 * @param {string} [doi]             DOI found in the tab URL.
 * @returns {number} 3 same DOI, 2 same URL, 1 same host, 0 otherwise.
 */
export function matchPending(entry, pdfUrl, doi) {
  if (doi && entry.doi && doi.toLowerCase() === entry.doi.toLowerCase()) return 3;
  const strip = (u) => String(u || "").replace(/[?#].*$/, "");
  let host = "";
  try {
    host = new URL(pdfUrl).hostname.replace(/^www\./, "");
  } catch (_) {
    return 0;
  }
  for (const u of entry.urls || []) {
    if (strip(u) === strip(pdfUrl)) return 2;
  }
  const hostKey = host.split(".").slice(-2).join(".");
  for (const u of [...(entry.urls || []), entry.pageUrl || ""]) {
    try {
      if (new URL(u).hostname.replace(/^www\./, "").endsWith(hostKey)) return 1;
    } catch (_) {
      /* ignore bad URL */
    }
  }
  return 0;
}
