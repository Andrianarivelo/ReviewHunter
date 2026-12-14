"""Benchmark Q: does the browser connector recover after "ReviewHunter updated, then browser restarted"?

Question: connector 1.4.2 is loaded in the browser, ReviewHunter replaces the connector's files (an update),
the browser is restarted, the user clicks the ReviewHunter button once. Another program holds the configured
port P and ReviewHunter runs on P+2. Does the connector reach ReviewHunter, and how fast?

Why it matters: after the restart the browser shows the new manifest but still runs the OLD background
script (which only asks port P). Connector 1.5.0 compared manifest versions, saw no difference and stayed
offline ("It could not be started: Not found"). Connector 1.5.1 carries its version in the code
(browser_extension/src/build.js), notices the old background and reloads itself.

Compared (same harness, same old connector, alternating trials):
    1.5.0   files of git revision PREVIOUS_REV (the previous release)
    1.5.1   files of the working tree
One trial = tools/extension_update_e2e.py steps 1 to 4 in a real Chromium with a throw-away profile and
stand-in servers on test ports (18765+). Nothing of the user's is used; ReviewHunter itself is not started.

Measures per trial
    old_background   True when the reported state was reproduced before the click (control of the harness)
    recovered        True when the connector is online on P+2 within LIMIT_S after opening the popup
    seconds          time from opening the popup to "online" (empty when not recovered)

Statistics
    * recovered: counts per version and Fisher's exact test, two-sided (two independent groups, a binary
      outcome, small n: no approximation needed, no distribution assumed).
    * seconds: median, minimum, maximum for the versions that recover (descriptive: the previous version
      never recovers, so there is no time to compare with).

Run:   .venv/Scripts/python.exe benchmarks/benchmark_connector_update.py measure
       python benchmarks/benchmark_connector_update.py plot          (needs matplotlib and scipy)
       or double-click benchmarks/Run_Connector_Update_Benchmark.cmd
Outputs: benchmarks/results/Q_connector_update_trials.csv, Q_connector_update_summary.csv,
         Q_connector_update_statistics.csv, Q_connector_update.{png,pdf,svg}
"""
# ============================================================================ PARAMETERS
PREVIOUS_REV = "347c40b"           # connector 1.5.0 (release 2.13.0)
VERSIONS = ["1.5.0", "1.5.1"]      # order on the figure; "1.5.1" = working tree
N_TRIALS = 5                       # per version
LIMIT_S = 30                       # give up waiting for "online" after this long
OUT_DIR = "benchmarks/results"     # relative to the repository root
PREFIX = "Q_connector_update"
# Figure styling
FIG_SIZE = (6.4, 2.6)              # inches, two panels
FIG_DPI = 300
FONT_SIZE = 8
COLORS = {"1.5.0": "#9aa3b2", "1.5.1": "#0284c7"}
BAR_WIDTH = 0.22                   # thin bars
POINT_SIZE = 18
# ============================================================================

import argparse
import asyncio
import csv
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIELDS = ["version", "trial", "old_background", "recovered", "seconds", "status_before", "status_after"]


# ---------------------------------------------------------------------------- measure
async def trial(e2e, args, source: Path) -> dict:
    """One trial: old connector loaded, files replaced by ``source``, browser restarted, popup opened."""
    work = Path(tempfile.mkdtemp(prefix="rh-update-e2e-"))
    ext_dir = e2e.old_connector(work, e2e.STALE_REV)             # connector 1.4.2
    port, servers = e2e.stand_ins()                              # other program on P, stand-in ReviewHunter on P+2
    profile = tempfile.mkdtemp(prefix="rh-update-profile-")
    proc, cdp, devtools = await e2e.start_browser(args, profile)
    try:
        # Load the old connector as the user did long ago (Developer mode, Load unpacked).
        ui, _ = await e2e.page(devtools, "chrome://extensions/")
        await asyncio.sleep(1.5)
        await ui.eval("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}).then(() => 1)")
        ext_id = (await cdp.send("Extensions.loadUnpacked", path=str(ext_dir)))["id"]
        base = f"chrome-extension://{ext_id}"
        await asyncio.sleep(2)
        opts, _ = await e2e.page(devtools, f"{base}/src/options/options.html")
        await asyncio.sleep(1)
        await opts.eval(f"chrome.storage.local.set({{serverUrl: 'http://127.0.0.1:{port}'}}).then(() => 1)")
        await asyncio.sleep(2)

        # The update, then the browser restart.
        await e2e.quit_browser(proc, cdp, profile, ext_id)
        e2e.replace_files(ext_dir, source=source)
        proc, cdp, devtools = await e2e.start_browser(args, profile)
        await asyncio.sleep(3)
        before = await e2e.ask_status(devtools, base)
        old_background = not before.get("build") and not before.get("online")

        # The user clicks the toolbar button once; then we only watch.
        t0 = time.time()
        await e2e.page(devtools, f"{base}/src/popup/popup.html")
        after, seconds = {}, None
        while time.time() - t0 < LIMIT_S:
            await asyncio.sleep(1)
            after = await e2e.ask_status(devtools, base)
            if after.get("online") and after.get("url") == f"http://127.0.0.1:{port + 2}":
                seconds = time.time() - t0
                break
        return {"old_background": old_background, "recovered": seconds is not None,
                "seconds": "" if seconds is None else round(seconds, 1),
                "status_before": json.dumps(before), "status_after": json.dumps(after)}
    finally:
        proc.kill()
        for srv in servers:
            srv.shutdown()
        await asyncio.sleep(1)
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(work, ignore_errors=True)


def measure(args) -> int:
    sys.path.insert(0, str(ROOT / "tools"))
    import extension_update_e2e as e2e

    out = ROOT / OUT_DIR
    out.mkdir(parents=True, exist_ok=True)
    previous = e2e.old_connector(Path(tempfile.mkdtemp(prefix="rh-update-e2e-")), PREVIOUS_REV)
    sources = {"1.5.0": previous, "1.5.1": ROOT / "browser_extension"}
    for version, folder in sources.items():                       # the labels must be true
        found = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))["version"]
        assert found == version, f"{folder} is connector {found}, not {version}"
    rows = []
    for i in range(1, N_TRIALS + 1):                              # alternate the versions: same conditions
        for version in VERSIONS:
            row = {"version": version, "trial": i, **asyncio.run(trial(e2e, args, sources[version]))}
            rows.append(row)
            print(f"{version} trial {i}: old background {row['old_background']}, recovered {row['recovered']}"
                  f"{', ' + str(row['seconds']) + ' s' if row['recovered'] else ''}", flush=True)
            with open(out / f"{PREFIX}_trials.csv", "w", newline="", encoding="utf-8") as f:   # saved as we go
                w = csv.DictWriter(f, fieldnames=FIELDS)
                w.writeheader()
                w.writerows(rows)
    shutil.rmtree(previous.parent, ignore_errors=True)
    return 0


# ---------------------------------------------------------------------------- plot
def plot(_args) -> int:
    import statistics

    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from scipy.stats import fisher_exact

    out = ROOT / OUT_DIR
    rows = list(csv.DictReader(open(out / f"{PREFIX}_trials.csv", encoding="utf-8")))
    invalid = [r for r in rows if r["old_background"] != "True"]
    if invalid:                                                   # the harness must reproduce the state
        print(f"warning: {len(invalid)} trial(s) did not start from the old background; they are kept and listed")
    data = {v: [r for r in rows if r["version"] == v] for v in VERSIONS}
    ok = {v: sum(r["recovered"] == "True" for r in data[v]) for v in VERSIONS}
    n = {v: len(data[v]) for v in VERSIONS}
    times = {v: [float(r["seconds"]) for r in data[v] if r["seconds"]] for v in VERSIONS}

    old, new = VERSIONS
    table = [[ok[new], n[new] - ok[new]], [ok[old], n[old] - ok[old]]]
    odds, p = fisher_exact(table, alternative="two-sided")
    with open(out / f"{PREFIX}_summary.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["version", "trials", "old_background_reproduced", "recovered", "median_s", "min_s", "max_s"])
        for v in VERSIONS:
            t = times[v]
            w.writerow([v, n[v], sum(r["old_background"] == "True" for r in data[v]), ok[v],
                        statistics.median(t) if t else "", min(t) if t else "", max(t) if t else ""])
    with open(out / f"{PREFIX}_statistics.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["comparison", "test", "table", "p_value", "smallest_possible_p", "note"])
        from math import comb
        w.writerow([f"recovered: {new} vs {old}", "Fisher exact, two-sided", json.dumps(table), f"{p:.4g}",
                    f"{2 / comb(n[new] + n[old], n[new]):.4g}",
                    "binary outcome, independent trials, exact test: no distribution assumed; "
                    f"time compared descriptively only ({old} never recovers within {LIMIT_S} s)"
                    if ok[old] == 0 else "binary outcome, independent trials, exact test"])

    plt.rcParams.update({"font.size": FONT_SIZE, "axes.spines.top": False, "axes.spines.right": False,
                         "svg.fonttype": "none", "pdf.fonttype": 42})
    fig, (a, b) = plt.subplots(1, 2, figsize=FIG_SIZE, gridspec_kw={"width_ratios": [1, 1], "wspace": 0.45})
    x = range(len(VERSIONS))
    # a: how often the connector recovered
    a.bar(x, [100 * ok[v] / n[v] for v in VERSIONS], width=BAR_WIDTH, color=[COLORS[v] for v in VERSIONS])
    for i, v in enumerate(VERSIONS):
        a.text(i, 100 * ok[v] / n[v] + 3, f"{ok[v]}/{n[v]}", ha="center", va="bottom")
    a.plot([0, 0, 1, 1], [116, 119, 119, 116], color="#334155", lw=0.8)
    a.text(0.5, 120, f"Fisher exact p = {p:.3g}", ha="center", va="bottom")
    a.set_xticks(list(x), [f"connector {v}" for v in VERSIONS])
    a.set_xlim(-0.6, 1.6)
    a.set_ylim(0, 135)
    a.set_yticks([0, 25, 50, 75, 100])
    a.set_ylabel("recovered after one click (%)")
    a.set_title("a  Reaches ReviewHunter on its other port", loc="left", fontsize=FONT_SIZE, fontweight="bold")
    # b: how long it took
    top = max([LIMIT_S] + [t for v in VERSIONS for t in times[v]])
    for i, v in enumerate(VERSIONS):
        if times[v]:
            jitter = [i + (k - (len(times[v]) - 1) / 2) * 0.05 for k in range(len(times[v]))]
            b.scatter(jitter, times[v], s=POINT_SIZE, color=COLORS[v], zorder=3)
            med = statistics.median(times[v])
            b.plot([i - 0.16, i + 0.16], [med, med], color="#0f172a", lw=1.2)
            b.text(i + 0.22, med, f"median {med:.1f} s", va="center")
        else:
            b.text(i, top * 0.5, f"never\n(limit {LIMIT_S} s)", ha="center", va="center", color="#64748b")
    b.axhline(LIMIT_S, color="#cbd5e1", lw=0.8, ls="--")
    b.set_xticks(list(x), [f"connector {v}" for v in VERSIONS])
    b.set_xlim(-0.6, 1.9)
    b.set_ylim(0, top * 1.12)
    b.set_ylabel("click to online (s)")
    b.set_title("b  Time to recover", loc="left", fontsize=FONT_SIZE, fontweight="bold")
    for ext in ("png", "pdf", "svg"):
        fig.savefig(out / f"{PREFIX}.{ext}", dpi=FIG_DPI, bbox_inches="tight")
    print(f"recovered {new}: {ok[new]}/{n[new]}, {old}: {ok[old]}/{n[old]}, Fisher exact p = {p:.4g}; "
          f"times {new}: {times[new]}")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("step", choices=("measure", "plot"))
    p.add_argument("--browser", default="", help="Chromium to use (default: Playwright's)")
    p.add_argument("--headed", action="store_true")
    args = p.parse_args()
    return measure(args) if args.step == "measure" else plot(args)


if __name__ == "__main__":
    sys.exit(main())
