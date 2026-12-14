"""Benchmark P: Windows setup program (ReviewHunter-Setup.exe) versus the previous Windows installers.

Question: on a clean Windows machine, is the new single-file setup program at least as reliable and as fast
as the two previous install methods?

Data: .github/workflows/installer.yml, one fresh GitHub "windows-latest" runner per method and per run.
Each job writes one result.json (method, success, seconds). Methods compared:
    installer   Install-ReviewHunter.bat  (previous: uses the runner's Python, downloads ~60 packages with pip)
    oneline     install.ps1               (previous: downloads a private Python with uv, then the packages)
    setup-exe   ReviewHunter-Setup.exe    (new: Python and packages inside the file; PATH without Python and
                                           pip pointed at a dead index, so nothing can be downloaded)
"seconds" is the wall time of the whole CI step: install, then opening the app from its Start menu shortcut
and waiting for the installed instance to answer. The two previous methods also stop the app and wait a
fixed 3 s inside the timed step (PREVIOUS_FIXED_WAIT_S); that constant is removed in the column
"seconds_adjusted" so that the comparison is not biased in favour of the new method.

Statistics (runs are paired: the three methods of one run install the same commit within the same minutes)
    * descriptive: median, minimum, maximum per method, success count
    * paired differences new - previous per run; Shapiro-Wilk on the differences is reported as a check
      only (n is small, the test has little power), so no normality is assumed:
    * exact sign-flip permutation test on the paired differences (two-sided). With n runs its smallest
      possible p-value is 2 / 2**n (0.0625 for n = 5): the effect size is the result, the p-value a bound.

Run:  uv run --no-project --with matplotlib --with scipy python benchmarks/benchmark_setup_exe.py
Outputs: benchmarks/results/P_setup_exe.{png,pdf,svg}, P_setup_exe_runs.csv, P_setup_exe_summary.csv,
         P_setup_exe_statistics.csv
"""
# ============================================================================ PARAMETERS
REPO = "Andrianarivelo/ReviewHunter"
# CI runs of the "installer" workflow that contain the three Windows methods (same code, repeated).
RUN_IDS = ["49271129686", "49272777514", "49273412665", "49273428358", "49273446087"]
METHODS = ["installer", "oneline", "setup-exe"]          # order on the figure
LABELS = {"installer": "Install-\nReviewHunter.bat\nPython present,\npip downloads",
          "oneline": "install.ps1\ndownloads Python\nand packages",
          "setup-exe": "ReviewHunter-\nSetup.exe\noffline, no Python"}
SHORT = {"installer": "the .bat installer", "oneline": "install.ps1"}   # names under panel b
NEW = "setup-exe"
PREVIOUS_FIXED_WAIT_S = 3          # "Start-Sleep 3" after the shutdown, inside the timed step of the old methods
OUT_DIR = "benchmarks/results"     # relative to the repository root
DOWNLOAD_DIR = "build/benchmark-setup-exe"   # git-ignored cache of the downloaded CI artifacts
PREFIX = "P_setup_exe"
# Figure styling
FIG_SIZE = (7.2, 2.9)              # inches, two panels
FIG_DPI = 300
FONT_SIZE = 8
COLORS = {"installer": "#9aa3b2", "oneline": "#64748b", "setup-exe": "#0284c7"}
BAR_WIDTH = 0.28                   # thin bars
POINT_SIZE = 16
# ============================================================================

import csv
import itertools
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def fetch(run_id: str) -> list[dict]:
    """Download the result artifacts of one CI run (cached) and return its Windows rows."""
    dest = ROOT / DOWNLOAD_DIR / run_id
    if not dest.exists():
        subprocess.run(["gh", "run", "download", run_id, "--repo", REPO, "--pattern", "result-windows-*",
                        "--dir", str(dest)], check=True)
    rows = []
    for f in sorted(dest.rglob("result.json")):
        r = json.loads(f.read_text(encoding="utf-8-sig"))
        if r.get("method") not in METHODS:
            continue
        seconds = float(r["seconds"])
        rows.append({"run_id": run_id, "method": r["method"],
                     "success": r["success"] is True or str(r["success"]).lower() == "true",
                     "seconds": seconds,
                     "seconds_adjusted": seconds - (0 if r["method"] == NEW else PREVIOUS_FIXED_WAIT_S)})
    return rows


def permutation_p(d) -> float:
    """Exact two-sided sign-flip permutation test of mean(d) = 0 for paired differences."""
    import numpy as np

    d = np.asarray(d, dtype=float)
    observed = abs(d.mean())
    flips = itertools.product((1, -1), repeat=len(d))
    hits = sum(abs((d * np.array(s)).mean()) >= observed - 1e-12 for s in flips)
    return hits / 2 ** len(d)


def write_csv(path: Path, rows: list[dict]) -> None:
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


def main() -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import numpy as np
    from scipy import stats

    out = ROOT / OUT_DIR
    rows = [r for rid in RUN_IDS for r in fetch(rid)]
    write_csv(out / f"{PREFIX}_runs.csv", sorted(rows, key=lambda r: (r["run_id"], METHODS.index(r["method"]))))
    by = {(r["run_id"], r["method"]): r for r in rows}

    # ---- descriptive summary per method
    summary = []
    for m in METHODS:
        vals = np.array([by[(rid, m)]["seconds_adjusted"] for rid in RUN_IDS if (rid, m) in by])
        ok = sum(by[(rid, m)]["success"] for rid in RUN_IDS if (rid, m) in by)
        summary.append({"method": m, "runs": len(vals), "successes": ok, "median_s": float(np.median(vals)),
                        "min_s": float(vals.min()), "max_s": float(vals.max())})
    write_csv(out / f"{PREFIX}_summary.csv", summary)

    # ---- paired comparisons new - previous
    statistics, diffs = [], {}
    for prev in [m for m in METHODS if m != NEW]:
        runs = [rid for rid in RUN_IDS if (rid, NEW) in by and (rid, prev) in by]
        d = np.array([by[(rid, NEW)]["seconds_adjusted"] - by[(rid, prev)]["seconds_adjusted"] for rid in runs])
        diffs[prev] = d
        shapiro_p = float(stats.shapiro(d).pvalue) if len(d) >= 3 and np.ptp(d) > 0 else float("nan")
        statistics.append({
            "comparison": f"{NEW} - {prev}", "n_paired_runs": len(d), "median_difference_s": float(np.median(d)),
            "min_difference_s": float(d.min()), "max_difference_s": float(d.max()),
            "runs_where_new_is_faster": int((d < 0).sum()),
            "shapiro_p_of_differences": round(shapiro_p, 4),
            "test": "exact sign-flip permutation, two-sided", "p_value": round(permutation_p(d), 4),
            "smallest_possible_p": round(2 / 2 ** len(d), 4),
        })
    write_csv(out / f"{PREFIX}_statistics.csv", statistics)

    # ---- figure: a) duration per method (thin bar = median, dots = runs)  b) paired differences per run
    plt.rcParams.update({"font.size": FONT_SIZE, "axes.spines.top": False, "axes.spines.right": False,
                         "svg.fonttype": "none"})
    fig, (a, b) = plt.subplots(1, 2, figsize=FIG_SIZE, gridspec_kw={"width_ratios": [1.25, 1]})
    for i, m in enumerate(METHODS):
        vals = [by[(rid, m)]["seconds_adjusted"] for rid in RUN_IDS if (rid, m) in by]
        a.bar(i, np.median(vals), BAR_WIDTH, color=COLORS[m], alpha=0.85)
        a.scatter(np.full(len(vals), i) + np.linspace(-0.07, 0.07, len(vals)), vals, s=POINT_SIZE, color="#0f172a",
                  zorder=3, linewidths=0)
        s = summary[i]
        a.text(i, max(vals) + 2, f"{s['median_s']:.0f} s\n{s['successes']}/{s['runs']} ok", ha="center", va="bottom",
               fontsize=FONT_SIZE - 1)
    a.set_xticks(range(len(METHODS)), [LABELS[m] for m in METHODS], fontsize=FONT_SIZE - 1.5)
    a.set_ylabel("install + first start from the shortcut, s")
    a.set_ylim(0, max(r["seconds_adjusted"] for r in rows) * 1.28)
    a.set_title("a  clean Windows runner (bar = median, dots = runs)", loc="left", fontsize=FONT_SIZE + 0.5)

    for i, (prev, d) in enumerate(diffs.items()):
        b.scatter(np.full(len(d), i) + np.linspace(-0.07, 0.07, len(d)), d, s=POINT_SIZE, color=COLORS[prev], zorder=3)
        b.hlines(np.median(d), i - 0.18, i + 0.18, color="#0f172a", lw=1.2)
    b.axhline(0, color="#94a3b8", lw=0.8, ls="--")
    # Statistics are written under each group (no text inside the plot area: nothing can overlap the points).
    b.set_xticks(range(len(diffs)),
                 [f"vs {SHORT[p]}\n"
                  f"median {st['median_difference_s']:+.0f} s\npermutation p = {st['p_value']:.4f}"
                  for p, st in zip(diffs, statistics)], fontsize=FONT_SIZE - 1.5)
    b.set_xlim(-0.6, len(diffs) - 0.4)
    b.set_ylabel("setup-exe minus previous method, s")
    n = statistics[0]["n_paired_runs"]
    b.set_title(f"b  paired by run, n = {n} (smallest possible p = {2 / 2 ** n:.4f})", loc="left",
                fontsize=FONT_SIZE + 0.5)
    fig.tight_layout()
    for ext in ("png", "pdf", "svg"):
        fig.savefig(out / f"{PREFIX}.{ext}", dpi=FIG_DPI, bbox_inches="tight")
    for line in summary + statistics:
        print(line)


if __name__ == "__main__":
    main()
