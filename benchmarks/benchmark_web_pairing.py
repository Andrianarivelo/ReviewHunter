"""Benchmark R: setting up the online library, 2.13.2 (PREV_REV) vs 2.14.0 (this working tree).

Three questions, one panel each.

    A. Is the sync state saved while the interface reads it? (measured)
       The sync thread saves ``web-sync.json`` while the Settings page polls it. Windows refuses to
       replace a file that is open, so in 2.13.2 the save raised PermissionError, the thread ended and
       the state (Drive folder id, last error) was lost. Each trial holds the state file open for a
       given time, as a poll does, and calls each version's own ``web_sync._save`` meanwhile.
       Outcome: the state was saved (yes/no) and how long the save took.
    B. Can a phone read the pairing code from the screen? (measured, deterministic)
       The same pairing drawn two ways: as first drafted during development (base64url JSON, quiet zone
       of one module) and as shipped (five short fields, standard quiet zone of four modules), at
       several sizes in screen pixels per module, slightly blurred like a camera image, then read with
       OpenCV's QR detector. The credentials are fake with the lengths of real ones.
    C. How many manual actions does a new device need? (counted from the documented procedure in
       pages/README.md of each version, not a measurement)

Statistics (plot step, scipy). A: Fisher's exact test on the 2x2 table version x (saved, lost);
assumption: independent trials (each one rewrites the file from scratch with its own reader). Read
its p-value with care: the probe forces the collision on every trial, so the two versions separate
completely by construction. It shows that the mechanism is fixed, not how often users met it (about
one test run in six, see the run history). B and C are deterministic counts: no test applies.

Usage:
    .venv/Scripts/python.exe benchmarks/benchmark_web_pairing.py measure
    %USERPROFILE%/miniconda3/python.exe benchmarks/benchmark_web_pairing.py plot
Outputs (benchmarks/results/): R_state_trials.csv, R_qr_matrices.json, R_qr_decoding.csv,
    R_setup_actions.csv, R_statistics.csv, R_web_pairing.{png,pdf,svg}

Run history (2026-12-18). Panel A first compared whole runs of tests/test_web_sync.py: 12/15 clean
runs for 2.13.2 against 15/15 for 2.14.0 (Fisher p = 0.22), then, rerun from scratch with 40 runs
each, 34/40 against 39/40 (p = 0.11). Neither is significant: the race shows in about one run out of
six, and the one unclean run of 2.14.0 was the test itself reading a file being replaced. Test runs
measure the mechanism too indirectly, so the panel now probes it directly, as described above.
"""
from __future__ import annotations

# ======================================================================================
# Parameters (edit here)
# ======================================================================================
PREV_REV = "44faf2c"                         # 2.13.2
VERSIONS = {"previous": "2.13.2", "current": "2.14.0"}
HOLD_MS = (5, 20, 100, 400)                  # A: how long the reader keeps the state file open
N_TRIALS = 10                                # A: saves per version and per hold time
TRIAL_TIMEOUT_S = 180
MODULE_PX = (2, 3, 4, 5, 6)                  # B: screen pixels per QR module
BLUR_SIGMA_PX = 0.6                          # B: Gaussian blur of the simulated camera image
QR_ERROR_LEVEL = "L"
SITE = "https://andrianarivelo.com/ReviewHunter/"
PAIR_PAGE = "pair.html"                      # B: the shipped link opens the site's pairing page
# Fake pairing with the lengths of a real one (client id 72, secret 35, refresh token 103, folder 33).
FAKE = {"client": "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com",
        "secret": "GOCSPX-test-only-secret-0000000000",
        "token": "1//0test-only-refresh-" + "x" * 81,
        "folder": "1AbCdEfGhIjKlMnOpQrStUvWxYz012345"}
# C: manual actions, counted from "Desktop sync" in pages/README.md (Drive API connection, which
# both versions need on the desktop, is not counted).
SETUP_ACTIONS = {
    "previous": {"first device": 10, "each later visit": 3},
    "current": {"first device": 1, "each later visit": 0},
}
SETUP_NOTES = {
    "previous": "enable web sync; add test user; create Web client; add origin; copy client ID; open panel; "
                "choose connection; paste ID; Connect with Google; choose account. Later: open panel, connect, account",
    "current": "click Open my library online (or scan the code). Later: nothing",
}
FIG_DPI = 300
FIG_SIZE_IN = (7.2, 2.5)
FONT_SIZE = 7
BAR_WIDTH = 0.18
COLORS = {"previous": "#9aa3b2", "current": "#0284c7"}

import argparse  # noqa: E402
import base64  # noqa: E402
import csv  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402
import tempfile  # noqa: E402
from pathlib import Path  # noqa: E402
from urllib.parse import quote  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "benchmarks" / "results"
NODE_CANDIDATES = ["node", str(Path.home() / "miniconda3" / "node.exe")]


def write_csv(name: str, rows: list[dict]) -> None:
    """Save a list of records as benchmarks/results/<name>."""
    RESULTS.mkdir(parents=True, exist_ok=True)
    with open(RESULTS / name, "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def read_csv(name: str) -> list[dict]:
    with open(RESULTS / name, newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


# ======================================================================================
# A. State file under polling
# ======================================================================================

def previous_tree() -> Path:
    """Return a git worktree of PREV_REV in the temp folder (created on first use)."""
    tree = Path(tempfile.gettempdir()) / f"reviewhunter-{PREV_REV}"
    if not (tree / "tests").is_dir():
        subprocess.run(["git", "worktree", "add", "--detach", str(tree), PREV_REV], cwd=ROOT, check=True)
    return tree


PROBE = """
import json, os, sys, tempfile, threading, time
os.environ["REVIEWHUNTER_HOME"] = tempfile.mkdtemp()
sys.path.insert(0, os.getcwd())
from doi_hunter_web import web_sync

holds, trials, rows = json.loads(sys.argv[1]), int(sys.argv[2]), []
web_sync._save({"folder": "first"})
for trial in range(1, trials + 1):
    for hold in holds:
        reader = open(web_sync._state_path(), "rb")           # the Settings page reading the state
        threading.Timer(hold / 1000, reader.close).start()
        started = time.perf_counter()
        try:
            web_sync._save({"folder": "saved", "trial": trial, "hold": hold})
            saved = True
        except PermissionError:
            saved = False
        seconds = time.perf_counter() - started
        time.sleep(hold / 1000 + 0.05)                        # the reader is gone before the next trial
        rows.append({"hold_ms": hold, "trial": trial, "saved": saved, "save_ms": round(seconds * 1000, 1)})
print(json.dumps(rows))
"""


def run_state_trials() -> None:
    """Save the state while a reader holds the file, with each version's own code."""
    rows = []
    for version, tree in (("previous", previous_tree()), ("current", ROOT)):
        done = subprocess.run([sys.executable, "-c", PROBE, json.dumps(HOLD_MS), str(N_TRIALS)], cwd=tree,
                              capture_output=True, text=True, timeout=TRIAL_TIMEOUT_S, check=True)
        for row in json.loads(done.stdout.strip().splitlines()[-1]):
            rows.append({"version": VERSIONS[version], **row})
        saved = sum(r["saved"] for r in rows if r["version"] == VERSIONS[version])
        print(f"{VERSIONS[version]}: {saved}/{len(HOLD_MS) * N_TRIALS} saves succeeded")
    write_csv("R_state_trials.csv", rows)


# ======================================================================================
# B. Pairing code as a QR matrix (the vendored encoder the desktop page uses)
# ======================================================================================

def pairing_links() -> dict[str, str]:
    """The same pairing as first drafted and as shipped."""
    draft = base64.urlsafe_b64encode(json.dumps({"v": 1, **FAKE}, separators=(",", ":")).encode()).decode().rstrip("=")
    suffix = ".apps.googleusercontent.com"
    fields = ["1", FAKE["client"][:-len(suffix)], FAKE["secret"], FAKE["token"], FAKE["folder"]]
    shipped = ",".join(quote(field, safe="/") for field in fields)
    return {"draft": SITE + "#pair=" + draft, "shipped": SITE + PAIR_PAGE + "#pair=" + shipped}


def qr_matrices() -> None:
    """Encode both links with static/vendor/qrcode.js (run by Node) and save the module matrices."""
    script = """
      const qrcode = require(process.argv[1]);
      const links = JSON.parse(process.argv[2]), out = {};
      for (const [name, link] of Object.entries(links)) {
        const code = qrcode(0, process.argv[3]); code.addData(link); code.make();
        const n = code.getModuleCount();
        out[name] = {link, modules: n, rows: Array.from({length: n}, (_, r) =>
          Array.from({length: n}, (_, c) => code.isDark(r, c) ? 1 : 0))};
      }
      console.log(JSON.stringify(out));"""
    encoder = str(ROOT / "doi_hunter_web" / "static" / "vendor" / "qrcode.js")
    for node in NODE_CANDIDATES:
        try:
            done = subprocess.run([node, "-e", script, encoder, json.dumps(pairing_links()), QR_ERROR_LEVEL],
                                  capture_output=True, text=True, check=True)
            break
        except (OSError, subprocess.CalledProcessError):
            continue
    else:
        raise SystemExit("Node.js is needed to run the QR encoder (tried: %s)" % ", ".join(NODE_CANDIDATES))
    RESULTS.mkdir(parents=True, exist_ok=True)
    (RESULTS / "R_qr_matrices.json").write_text(done.stdout, encoding="utf-8")


def decode_qr() -> list[dict]:
    """Draw each matrix at every size, blur it slightly and read it back with OpenCV."""
    import cv2
    import numpy as np

    quiet = {"draft": 1, "shipped": 4}     # quiet zone in modules, as each variant was drawn
    detector = cv2.QRCodeDetector()
    rows = []
    for name, entry in json.loads((RESULTS / "R_qr_matrices.json").read_text(encoding="utf-8")).items():
        matrix = np.array(entry["rows"], dtype=np.uint8)
        for px in MODULE_PX:
            padded = np.pad(matrix, quiet[name])
            image = np.kron(1 - padded, np.ones((px, px), dtype=np.uint8)) * 255
            image = cv2.GaussianBlur(image, (0, 0), BLUR_SIGMA_PX)
            text, _, _ = detector.detectAndDecode(image)
            rows.append({"variant": name, "link_characters": len(entry["link"]), "modules": entry["modules"],
                         "quiet_zone_modules": quiet[name], "px_per_module": px, "image_px": image.shape[0],
                         "decoded": text == entry["link"]})
    write_csv("R_qr_decoding.csv", rows)
    return rows


# ======================================================================================
# Plot + statistics
# ======================================================================================

def plot() -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from scipy.stats import fisher_exact

    plt.rcParams.update({"font.size": FONT_SIZE, "axes.spines.top": False, "axes.spines.right": False,
                         "svg.fonttype": "none", "pdf.fonttype": 42})
    trials = read_csv("R_state_trials.csv")
    decoding = decode_qr()
    actions = [{"version": VERSIONS[v], "moment": moment, "manual_actions": count, "counted_as": SETUP_NOTES[v]}
               for v, moments in SETUP_ACTIONS.items() for moment, count in moments.items()]
    write_csv("R_setup_actions.csv", actions)

    # ---- A: proportion of saves that succeeded, Fisher's exact test ----
    clean = {v: sum(r["saved"] == "True" for r in trials if r["version"] == VERSIONS[v]) for v in VERSIONS}
    total = {v: sum(r["version"] == VERSIONS[v] for r in trials) for v in VERSIONS}
    table = [[clean["previous"], total["previous"] - clean["previous"]],
             [clean["current"], total["current"] - clean["current"]]]
    odds, p_value = fisher_exact(table)
    statistics = [{"panel": "A", "comparison": "state saved while a reader holds the file, previous vs current",
                   "test": "Fisher exact (two-sided); the probe forces the collision on every trial, so "
                           "the separation is complete by construction",
                   "assumption": "independent trials (the file is rewritten from scratch with its own reader each time)",
                   "previous": f"{clean['previous']}/{total['previous']}",
                   "current": f"{clean['current']}/{total['current']}", "statistic": f"odds ratio {odds:.3g}",
                   "p_value": f"{p_value:.4g}"}]
    shipped = {r["px_per_module"]: r for r in decoding if r["variant"] == "shipped"}
    draft = {r["px_per_module"]: r for r in decoding if r["variant"] == "draft"}
    statistics.append({"panel": "B", "comparison": "smallest readable size, draft vs shipped",
                       "test": "none (deterministic)", "assumption": "",
                       "previous": f"{min((px for px, r in draft.items() if r['decoded']), default='none')} px/module, "
                                   f"{next(iter(draft.values()))['modules']} modules",
                       "current": f"{min((px for px, r in shipped.items() if r['decoded']), default='none')} px/module, "
                                  f"{next(iter(shipped.values()))['modules']} modules",
                       "statistic": "", "p_value": ""})
    statistics.append({"panel": "C", "comparison": "manual actions, first device / each later visit",
                       "test": "none (counted from the documented procedure)", "assumption": "",
                       "previous": "{first device} / {each later visit}".format(**SETUP_ACTIONS["previous"]),
                       "current": "{first device} / {each later visit}".format(**SETUP_ACTIONS["current"]),
                       "statistic": "", "p_value": ""})
    write_csv("R_statistics.csv", statistics)

    figure, (ax_a, ax_b, ax_c) = plt.subplots(1, 3, figsize=FIG_SIZE_IN, gridspec_kw={"width_ratios": [1, 1.5, 1.3]})

    # A
    for i, version in enumerate(VERSIONS):
        share = 100 * clean[version] / total[version]
        ax_a.bar(i, share, width=BAR_WIDTH, color=COLORS[version])
        ax_a.text(i, share + 2, f"{clean[version]}/{total[version]}", ha="center", va="bottom")
    ax_a.set_xticks(range(2), [VERSIONS[v] for v in VERSIONS])
    ax_a.set_xlim(-0.6, 1.6)
    ax_a.set_ylim(0, 152)
    ax_a.set_yticks([0, 50, 100])
    ax_a.set_ylabel("state saved (%)")
    ax_a.plot([0, 1], [114, 114], color="black", linewidth=0.6)
    ax_a.text(0.5, 118, f"forced collision\nFisher exact p = {p_value:.3g}", ha="center", va="bottom")
    ax_a.set_title("A  Saving while the page reads", loc="left", fontsize=FONT_SIZE, fontweight="bold")

    # B
    for row, (name, label, color) in enumerate([("draft", "first draft", COLORS["previous"]),
                                                ("shipped", "shipped", COLORS["current"])]):
        records = [r for r in decoding if r["variant"] == name]
        for r in records:
            ok = r["decoded"]
            ax_b.scatter(r["px_per_module"], row, s=42, marker="o" if ok else "x",
                         color=color if ok else "#e11d48", linewidths=1)
        ax_b.text(MODULE_PX[-1] + 0.6, row, f"{records[0]['modules']} modules\n{records[0]['link_characters']} characters",
                  va="center", ha="left")
    ax_b.set_yticks([0, 1], ["first draft", "shipped"])
    ax_b.set_ylim(-0.6, 1.6)
    ax_b.set_xlim(MODULE_PX[0] - 0.5, MODULE_PX[-1] + 3.4)
    ax_b.set_xticks(MODULE_PX)
    ax_b.set_xlabel("screen pixels per module  (o read, x not read)")
    ax_b.set_title("B  Pairing code read by a camera", loc="left", fontsize=FONT_SIZE, fontweight="bold")

    # C
    moments = list(SETUP_ACTIONS["previous"])
    for i, version in enumerate(VERSIONS):
        for j, moment in enumerate(moments):
            count = SETUP_ACTIONS[version][moment]
            x = j + (i - 0.5) * (BAR_WIDTH + 0.06)
            ax_c.bar(x, count, width=BAR_WIDTH, color=COLORS[version], label=VERSIONS[version] if j == 0 else None)
            ax_c.text(x, count + 0.2, str(count), ha="center", va="bottom")
    ax_c.set_xticks(range(len(moments)), moments)
    ax_c.set_ylim(0, 12.5)
    ax_c.set_ylabel("manual actions (count)")
    ax_c.legend(frameon=False, loc="upper right", handlelength=1)
    ax_c.set_title("C  Opening the library online", loc="left", fontsize=FONT_SIZE, fontweight="bold")

    figure.tight_layout(w_pad=1.6)
    for extension in ("png", "pdf", "svg"):
        figure.savefig(RESULTS / f"R_web_pairing.{extension}", dpi=FIG_DPI)
    for row in statistics:
        print(row)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("step", choices=["measure", "plot"])
    step = parser.parse_args().step
    if step == "measure":
        os.environ.setdefault("PYTHONUNBUFFERED", "1")
        qr_matrices()
        run_state_trials()
    else:
        plot()


if __name__ == "__main__":
    main()
