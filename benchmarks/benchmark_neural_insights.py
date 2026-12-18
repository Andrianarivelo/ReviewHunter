"""Benchmark S: the neural insights of 2.15.0 against 2.14.0 and against methods without a network.

Three questions, one panel each (the measurements are made by neural_insights_eval.mjs, in Node,
with the very code the app ships: doi_hunter_web/static/js/neural.js).

    A. Nearest papers. Share of the 10 nearest papers that share a keyword with the paper (the
       keywords are hidden from every method) or, on a private library, a collection.
       previous = "Similar papers" of 2.14.0 (title words); tfidf = shared rare terms of title and
       abstract; network = the network alone; blend = what 2.15.0 ships (half network, half tfidf);
       smoothed = the vectors used by the map and the themes.
    B. Speed. Time to read, train, draw the map and compute the four views, by selection size.
    C. Hidden links. The network is trained on the oldest 70 % of the dated papers; a candidate pair
       is right when a later paper combines its two concepts. AUC of each ranking (0.5 = chance).

Statistics (scipy).
    A. Paired, per paper: Wilcoxon signed-rank test of blend against previous, blend against tfidf
       and network against tfidf, Holm-corrected within each corpus and answer key. Assumptions:
       (1) the differences are symmetric around their median: checked with their skewness, and
       the sign test (no symmetry needed) is reported beside it; (2) papers are independent:
       not strictly true (two papers can be each other's neighbour), so the p-values are
       optimistic. The bootstrap interval of the mean difference is given as well.
    B. Descriptive (mean and standard deviation of 5 runs): no test.
    C. AUC with a bootstrap interval over the candidate pairs; shipped ranking against popularity
       and against bridges by paired bootstrap of the AUC difference. Assumption: candidate pairs
       are independent, which is not strictly true (pairs share concepts): intervals are optimistic.
       Shown list against all candidates: one-sided hypergeometric test. Shown list against the
       list that popularity alone, or bridges alone, would have shown (same length, same limit per
       concept): Fisher's exact test on the counts. Assumption: the two lists are independent
       samples, which is not true (they can share pairs), and 14 pairs give little power: read the
       counts, not the p-value.
    Selection bias, stated plainly: the weight of closeness in the shipped ranking (C) and the
    training settings (A) were chosen while looking at these same corpora, at a time when the
    concepts of the private library were its owner's tags. C now uses the concepts the app uses
    (keywords, or title phrases when there are none) and the weight was not tuned again. C is still
    an in-sample comparison for "shipped" on the sample; the baselines have no free parameter.

Usage (or double-click Run_Neural_Insights_Benchmark.cmd):
    python benchmarks/benchmark_neural_insights.py measure [--private <export.json>]
    python benchmarks/benchmark_neural_insights.py plot
Outputs (benchmarks/results/): S_neighbours_per_paper.csv, S_neighbours_seeds.csv, S_speed_runs.csv,
    S_links_candidates.csv, S_links_shown.csv (measure); S_statistics.csv, S_summary.csv,
    S_neural_insights.{png,pdf,svg} (plot)
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

# ======================================================================================
# Parameters (edit here)
# ======================================================================================
NODE_CANDIDATES = ("node", str(Path.home() / "miniconda3" / "node.exe"))   # first one found is used
N_BOOT = 2000                      # bootstrap resamples (A: mean difference, C: AUC)
SEED = 20261218                    # of the bootstrap
ALPHA = 0.05
METHODS = ["previous", "tfidf", "network", "blend", "smoothed"]
METHOD_LABELS = {"previous": "2.14 similar papers", "tfidf": "shared terms (TF-IDF)", "network": "network alone",
                 "blend": "2.15 nearest papers", "smoothed": "map vectors"}
COMPARISONS = [("blend", "previous"), ("blend", "tfidf"), ("network", "tfidf")]   # A: paired tests
RANKINGS = ["shipped", "closeness", "popularity", "bridges", "network_guess"]
RANKING_LABELS = {"shipped": "2.15 ranking", "closeness": "closeness alone", "popularity": "popularity",
                  "bridges": "bridges", "network_guess": "network's direct guess"}
STAGES = {"read": ["read_ms"], "train": ["train_ms"], "map": ["map_ms"], "views": ["themes_ms", "digest_ms", "links_ms", "guide_ms"]}
LIST_BASELINES = ["popularity", "bridges"]   # C: lists a ranking without the network would have shown
LIST_REPEAT = 3                    # a concept appears at most this often in a list (as in neural.js links())
# Figure styling
FIG_SIZE_IN = (7.6, 2.75)
FIG_DPI = 300
FONT_SIZE = 7
BAR_WIDTH = 0.13                   # thin bars
COLORS = {"previous": "#9aa3ad", "tfidf": "#f2a600", "network": "#00b894", "blend": "#257de0", "smoothed": "#6a4ce2",
          "read": "#9aa3ad", "train": "#257de0", "map": "#00b894", "views": "#f2a600",
          "shipped": "#257de0", "closeness": "#00b894", "popularity": "#9aa3ad", "bridges": "#f2a600", "network_guess": "#ec4647"}

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "benchmarks" / "results"


# ======================================================================================
# Measure: run the Node script (it loads the shipped neural.js)
# ======================================================================================
def measure(arguments: list[str]) -> None:
    """Run neural_insights_eval.mjs; `--private <file>` adds a private library (numbers only are written)."""
    node = next((found for name in NODE_CANDIDATES if (found := shutil.which(name) or (name if Path(name).is_file() else None))), None)
    if not node:
        sys.exit("Node.js was not found: install it or add its path to NODE_CANDIDATES.")
    subprocess.run([node, str(ROOT / "benchmarks" / "neural_insights_eval.mjs"), *arguments], cwd=ROOT, check=True)


# ======================================================================================
# Statistics
# ======================================================================================
def holm(p_values: list[float]) -> list[float]:
    """Holm's step-down correction of a family of p-values."""
    order = sorted(range(len(p_values)), key=lambda i: p_values[i])
    adjusted, running = [0.0] * len(p_values), 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (len(p_values) - rank) * p_values[i]))
        adjusted[i] = running
    return adjusted


def auc(score, positive) -> float:
    """Area under the ROC curve from ranks (ties share their rank)."""
    from scipy.stats import rankdata

    ranks, n_pos = rankdata(score), int(positive.sum())
    return float((ranks[positive == 1].sum() - n_pos * (n_pos + 1) / 2) / (n_pos * (len(positive) - n_pos)))


def stars(p: float) -> str:
    return "***" if p < 0.001 else "**" if p < 0.01 else "*" if p < ALPHA else "ns"


def analyse():
    """Compute every statistic; returns the tables the figure needs and writes S_statistics.csv and S_summary.csv."""
    import numpy as np
    import pandas as pd
    from scipy import stats

    rng = np.random.default_rng(SEED)
    rows, summary = [], []

    # ---- A. Neighbours: paired per paper -------------------------------------------------
    per_paper = pd.read_csv(OUT / "S_neighbours_per_paper.csv")
    value = per_paper.columns[-1]
    groups = []
    for (corpus, key), part in per_paper.groupby(["corpus", "answer_key"], sort=False):
        wide = part.pivot(index="paper", columns="method", values=value)
        label = f"{corpus} · {key}"
        groups.append((label, wide))
        for method in METHODS:
            boot = rng.choice(wide[method].to_numpy(), (N_BOOT, len(wide)), replace=True).mean(axis=1)
            summary.append({"panel": "A", "corpus": label, "item": method, "n": len(wide), "mean": wide[method].mean(),
                            "ci_low": np.percentile(boot, 2.5), "ci_high": np.percentile(boot, 97.5), "unit": value})
        raw_p, family = [], []
        for a, b in COMPARISONS:
            diff = (wide[a] - wide[b]).to_numpy()
            nonzero = diff[diff != 0]
            wilcoxon = stats.wilcoxon(nonzero) if len(nonzero) else None
            sign = stats.binomtest(int((nonzero > 0).sum()), len(nonzero), 0.5) if len(nonzero) else None
            boot = rng.choice(diff, (N_BOOT, len(diff)), replace=True).mean(axis=1)
            family.append({"panel": "A", "corpus": label, "comparison": f"{a} - {b}", "n": len(diff), "estimate": diff.mean(),
                           "ci_low": np.percentile(boot, 2.5), "ci_high": np.percentile(boot, 97.5),
                           "test": "Wilcoxon signed-rank (paired)", "statistic": wilcoxon.statistic if wilcoxon else np.nan,
                           "p": wilcoxon.pvalue if wilcoxon else 1.0,
                           "assumption_check": f"skewness of differences {stats.skew(diff):+.2f} (symmetry assumed); "
                                               f"sign test p = {sign.pvalue if sign else 1.0:.3g}; papers not strictly independent"})
            raw_p.append(family[-1]["p"])
        for entry, adjusted in zip(family, holm(raw_p)):
            entry["p_holm"] = adjusted
            rows.append(entry)

    # Spread across training seeds (how much the result moves when the network starts elsewhere).
    seeds = pd.read_csv(OUT / "S_neighbours_seeds.csv")
    for (corpus, key, method), part in seeds.groupby(["corpus", "answer_key", "method"], sort=False):
        if len(part) > 1:
            summary.append({"panel": "A-seeds", "corpus": f"{corpus} · {key}", "item": method, "n": len(part), "mean": part.iloc[:, -1].mean(),
                            "ci_low": part.iloc[:, -1].min(), "ci_high": part.iloc[:, -1].max(), "unit": "mean precision, min and max over seeds"})

    # ---- B. Speed -------------------------------------------------------------------------
    speed = pd.read_csv(OUT / "S_speed_runs.csv")
    for (corpus, papers), part in speed.groupby(["corpus", "papers"], sort=False):
        for stage, columns in {**STAGES, "total": ["total_ms"]}.items():
            values = part[columns].sum(axis=1)
            summary.append({"panel": "B", "corpus": f"{corpus} ({papers} papers)", "item": stage, "n": len(part), "mean": values.mean(),
                            "ci_low": values.mean() - values.std(ddof=1), "ci_high": values.mean() + values.std(ddof=1), "unit": "ms (mean ± SD)"})

    # ---- C. Hidden links ------------------------------------------------------------------
    candidates = pd.read_csv(OUT / "S_links_candidates.csv")
    shown = pd.read_csv(OUT / "S_links_shown.csv")
    links, list_hits = {}, {}
    for corpus, part in candidates.groupby("corpus", sort=False):
        y = part["together_later"].to_numpy()
        index = rng.integers(0, len(part), (N_BOOT, len(part)))
        boots = {}
        for ranking in RANKINGS:
            score = part[ranking].to_numpy()
            boots[ranking] = np.array([auc(score[i], y[i]) for i in index if 0 < y[i].sum() < len(i)])
            links[(corpus, ranking)] = (auc(score, y), *np.percentile(boots[ranking], [2.5, 97.5]))
            summary.append({"panel": "C", "corpus": corpus, "item": ranking, "n": len(part), "mean": links[(corpus, ranking)][0],
                            "ci_low": links[(corpus, ranking)][1], "ci_high": links[(corpus, ranking)][2], "unit": "AUC (bootstrap 95 %)"})
        raw_p, family = [], []
        for other in ("popularity", "bridges", "network_guess"):
            diff = boots["shipped"] - boots[other]
            p = min(1.0, 2 * min((diff <= 0).mean(), (diff >= 0).mean()) + 1 / N_BOOT)
            family.append({"panel": "C", "corpus": corpus, "comparison": f"shipped - {other} (AUC)", "n": len(part),
                           "estimate": links[(corpus, "shipped")][0] - links[(corpus, other)][0], "ci_low": np.percentile(diff, 2.5),
                           "ci_high": np.percentile(diff, 97.5), "test": "paired bootstrap of the AUC difference", "statistic": np.nan, "p": p,
                           "assumption_check": "candidate pairs share concepts (not independent): interval optimistic; "
                                               "shipped weight chosen on these corpora (in-sample)"})
            raw_p.append(p)
        for entry, adjusted in zip(family, holm(raw_p)):
            entry["p_holm"] = adjusted
            rows.append(entry)
        # The list the app shows against all candidates.
        listed = shown[shown.corpus == corpus]
        hits, base = int(listed.together_later.sum()), y.mean()
        p = float(stats.hypergeom.sf(hits - 1, len(part), int(y.sum()), len(listed)))
        rows.append({"panel": "C", "corpus": corpus, "comparison": "shown list - all candidates (share combined later)", "n": len(listed),
                     "estimate": hits / len(listed) - base, "ci_low": np.nan, "ci_high": np.nan, "test": "hypergeometric, one-sided",
                     "statistic": hits, "p": p, "p_holm": p, "assumption_check": "list drawn without replacement from the candidates; in-sample ranking"})
        summary.append({"panel": "C-list", "corpus": corpus, "item": "shown list", "n": len(listed), "mean": hits / len(listed),
                        "ci_low": base, "ci_high": np.nan, "unit": "share combined later (ci_low = all candidates)"})
        # The same list rebuilt from the candidates must give the same count (checks top_list against the app).
        assert int(top_list(part, "shipped", len(listed)).together_later.sum()) == hits, "top_list differs from the list the app shows"
        # Lists that a ranking without the network would have shown: the fair comparison for the shown list.
        for other in LIST_BASELINES:
            other_hits = int(top_list(part, other, len(listed)).together_later.sum())
            list_hits[(corpus, other)] = other_hits
            p = float(stats.fisher_exact([[hits, len(listed) - hits], [other_hits, len(listed) - other_hits]])[1])
            rows.append({"panel": "C", "corpus": corpus, "comparison": f"shown list - {other} list (pairs combined later, of {len(listed)})",
                         "n": len(listed), "estimate": hits - other_hits, "ci_low": np.nan, "ci_high": np.nan, "test": "Fisher exact, two-sided",
                         "statistic": other_hits, "p": p, "p_holm": p,
                         "assumption_check": "lists can share pairs (not independent) and are short: low power, read the counts"})
            summary.append({"panel": "C-list", "corpus": corpus, "item": f"{other} list", "n": len(listed), "mean": other_hits / len(listed),
                            "ci_low": base, "ci_high": np.nan, "unit": "share combined later (ci_low = all candidates)"})
        list_hits[(corpus, "shipped")] = hits

    statistics = pd.DataFrame(rows)
    statistics["significant"] = statistics["p_holm"] < ALPHA
    statistics.to_csv(OUT / "S_statistics.csv", index=False, float_format="%.5g")
    pd.DataFrame(summary).to_csv(OUT / "S_summary.csv", index=False, float_format="%.5g")
    return groups, statistics, speed, links, candidates, shown, list_hits


def top_list(part, ranking: str, size: int, repeat: int = LIST_REPEAT):
    """The `size` best candidate pairs of one corpus by `ranking`, each concept at most `repeat` times.

    This is the rule the app applies to its own ranking, so every ranking is judged on the list it would show.
    """
    used, kept = {}, []
    for row in part.sort_values(ranking, ascending=False, kind="stable").itertuples():
        if used.get(row.concept_a, 0) >= repeat or used.get(row.concept_b, 0) >= repeat:
            continue
        used[row.concept_a] = used.get(row.concept_a, 0) + 1
        used[row.concept_b] = used.get(row.concept_b, 0) + 1
        kept.append(row.Index)
        if len(kept) == size:
            break
    return part.loc[kept]


# ======================================================================================
# Figure
# ======================================================================================
def plot() -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import numpy as np

    groups, statistics, speed, links, candidates, shown, list_hits = analyse()
    plt.rcParams.update({"font.size": FONT_SIZE, "axes.spines.top": False, "axes.spines.right": False, "axes.linewidth": 0.6,
                         "xtick.major.width": 0.6, "ytick.major.width": 0.6, "svg.fonttype": "none", "pdf.fonttype": 42})
    fig, (ax_a, ax_b, ax_c) = plt.subplots(1, 3, figsize=FIG_SIZE_IN, gridspec_kw={"width_ratios": [1.7, 0.75, 1.3]}, constrained_layout=True)
    rng = np.random.default_rng(SEED)

    # A. Precision of the nearest papers: thin bars with bootstrap intervals, stars for blend against previous and tfidf.
    for g, (label, wide) in enumerate(groups):
        for m, method in enumerate(METHODS):
            values = wide[method].to_numpy()
            boot = rng.choice(values, (N_BOOT, len(values)), replace=True).mean(axis=1)
            x = g + (m - (len(METHODS) - 1) / 2) * (BAR_WIDTH + 0.02)
            ax_a.bar(x, values.mean(), BAR_WIDTH, color=COLORS[method], label=METHOD_LABELS[method] if not g else None)
            ax_a.errorbar(x, values.mean(), yerr=[[values.mean() - np.percentile(boot, 2.5)], [np.percentile(boot, 97.5) - values.mean()]],
                          color="#263247", linewidth=0.6, capsize=1.2, capthick=0.6)
        tests = statistics[(statistics.panel == "A") & (statistics.corpus == label)].set_index("comparison")
        top = max(wide[method].mean() for method in METHODS)
        ax_a.text(g, top + 0.06, f"vs 2.14 {stars(tests.loc['blend - previous', 'p_holm'])}\nvs TF-IDF {stars(tests.loc['blend - tfidf', 'p_holm'])}",
                  ha="center", va="bottom", fontsize=FONT_SIZE - 1.5, color="#263247", linespacing=1.15)
    ax_a.set_xticks(range(len(groups)), [f"{label.replace(' · ', chr(10))}\nn = {len(wide)}" for label, wide in groups], fontsize=FONT_SIZE - 1)
    ax_a.set_ylabel("precision of the 10 nearest papers")
    ax_a.set_ylim(0, 1.02)
    ax_a.set_title("A  Nearest papers (answer key hidden)", loc="left", fontsize=FONT_SIZE + 1, fontweight="bold")
    ax_a.legend(frameon=False, fontsize=FONT_SIZE - 1.5, ncol=2, loc="upper right", handlelength=0.9, columnspacing=0.9, borderaxespad=0.1)

    # B. Time per stage, stacked thin bars, total above.
    sizes = speed.groupby(["corpus", "papers"], sort=False).mean(numeric_only=True).reset_index()
    for i, row in sizes.iterrows():
        bottom = 0.0
        for stage, columns in STAGES.items():
            height = float(sum(row[column] for column in columns)) / 1000
            ax_b.bar(i, height, 0.3, bottom=bottom, color=COLORS[stage], edgecolor="white", linewidth=0.6, label=stage if not i else None)
            bottom += height
        ax_b.text(i, bottom + 0.03, f"{bottom:.2f} s", ha="center", va="bottom", fontsize=FONT_SIZE - 1)
    ax_b.set_xticks(range(len(sizes)), [f"{int(papers)}" for papers in sizes.papers])
    ax_b.set_xlim(-0.75, len(sizes) - 0.45)      # room between the axis and the first total
    ax_b.set_xlabel("papers in the selection")
    ax_b.set_ylabel("time (s), mean of 5 runs")
    ax_b.set_ylim(0, max(1.0, ax_b.get_ylim()[1] * 1.25))
    ax_b.set_title("B  Speed (Node, V8)", loc="left", fontsize=FONT_SIZE + 1, fontweight="bold")
    ax_b.legend(frameon=False, fontsize=FONT_SIZE - 1.5, loc="upper left", handlelength=0.9, borderaxespad=0.1)

    # C. Hidden links: AUC of each ranking with bootstrap intervals, chance line.
    corpora = list(dict.fromkeys(candidates.corpus))
    for c, corpus in enumerate(corpora):
        for r, ranking in enumerate(RANKINGS):
            value, low, high = links[(corpus, ranking)]
            x = c + (r - (len(RANKINGS) - 1) / 2) * (BAR_WIDTH + 0.02)
            ax_c.bar(x, value - 0.5, BAR_WIDTH, bottom=0.5, color=COLORS[ranking], label=RANKING_LABELS[ranking] if not c else None)
            ax_c.errorbar(x, value, yerr=[[value - low], [high - value]], color="#263247", linewidth=0.6, capsize=1.2, capthick=0.6)
    ax_c.axhline(0.5, color="#263247", linewidth=0.6, linestyle=(0, (3, 3)))

    def group_label(corpus: str) -> str:
        """Name of a corpus with the lists of 14 under it: pairs later combined in the shown list, in a
        popularity-only list, and among all candidate pairs (written under the axis, clear of the bars)."""
        part, size = candidates[candidates.corpus == corpus], int((shown.corpus == corpus).sum())
        return (f"{corpus}\n{len(part)} pairs\nlisted {list_hits[(corpus, 'shipped')]}/{size}\n"
                f"popularity {list_hits[(corpus, 'popularity')]}/{size}\nall pairs {part.together_later.mean():.0%}")

    ax_c.set_xticks(range(len(corpora)), [group_label(corpus) for corpus in corpora], fontsize=FONT_SIZE - 1)
    ax_c.set_ylabel("AUC (0.5 = chance)")
    lowest = min(low for _, low, _ in links.values())           # the lowest interval must stay inside the panel
    ax_c.set_ylim(min(0.4, np.floor(lowest * 20) / 20 - 0.02), 1.0)
    ax_c.set_title("C  Hidden links vs later papers", loc="left", fontsize=FONT_SIZE + 1, fontweight="bold")
    ax_c.legend(frameon=False, fontsize=FONT_SIZE - 1.5, loc="upper right", handlelength=0.9, borderaxespad=0.1, ncol=2, columnspacing=0.9)

    for extension in ("png", "pdf", "svg"):
        fig.savefig(OUT / f"S_neural_insights.{extension}", dpi=FIG_DPI)
    print(statistics[["panel", "corpus", "comparison", "n", "estimate", "p", "p_holm"]].to_string(index=False))
    print("figure and tables written to", OUT)


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "plot"
    if command == "measure":
        measure(sys.argv[2:])
    elif command == "plot":
        plot()
    else:
        sys.exit(__doc__)
