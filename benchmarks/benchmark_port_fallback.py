"""Benchmark O: starting ReviewHunter when its port is taken, 2.12.0 (PREV_REV) vs 2.13.0 (this working tree).

All measurements are real runs of each version's own launcher (``python -m doi_hunter_web.launcher``), each
trial with a fresh temporary library and a random preferred port P (REVIEWHUNTER_PORT), so the user's
library and the real port 8765 are never involved. The previous version runs from a git worktree.

    A. Port conflict. Another program holds P before the launch. Two kinds of neighbour, alternating:
       "silent" (accepts connections, never answers: a hung program) and "http" (answers 404 like any
       local web server; the user's case was a Python web server of another project).
       Outcome per trial: did ReviewHunter start (launcher exit 0 and a server of this library answering),
       on which port, the launcher's wall time to its outcome, and whether the neighbour still runs.
    B. No conflict (regression check). Cold start on a free port, launcher wall time until it returns
       (it returns once the server answers). Paired by trial, the version that goes first alternates.
    C. Settings > Restart while the app page is open. A WebSocket client stays connected to /ws/jobs (what
       an open app tab does), then POST /api/system/restart. Outcome: time until a new process serves,
       and whether the OLD process still exists ZOMBIE_WAIT_S seconds after the request.

Statistics (plot step, scipy): proportions (A started, C lingering) with Fisher's exact test on the 2x2
table version x outcome (assumption: independent trials, true by construction: fresh library and port per
trial). Times: Shapiro-Wilk on each sample (A, C) or on the paired differences (B) decides the test:
Welch t-test / paired t-test when normality is not rejected (p > 0.05), otherwise Mann-Whitney U /
Wilcoxon signed-rank. Medians and IQR are always reported.

Usage:
    .venv/Scripts/python.exe benchmarks/benchmark_port_fallback.py measure [--prev <worktree of PREV_REV>]
    %USERPROFILE%/miniconda3/python.exe benchmarks/benchmark_port_fallback.py plot
Outputs (benchmarks/results/): O_conflict_start.csv, O_start_latency.csv, O_restart_ws.csv,
    O_statistics.csv, O_port_fallback.{png,pdf,svg}

Run history (2026-12-08): the complete run (CSVs above) measured 2.13.0 before two fixes it motivated:
the restart wait ignored the library lock (one restart took 14.3 s) and a silent program was probed twice
(10.5 s). A rerun after both fixes was stopped by the host at trial A5 (low memory); its trials are kept in
O_conflict_start_rerun_partial.csv and drawn as a third column in panel A2. The restart-wait fix is covered
by tests/test_ports.py::test_prepare_stops_waiting_once_the_lock_is_released instead of a rerun.
The "output" column (launcher messages, not a measurement) shows the temporary folder as <tmp>.
"""
from __future__ import annotations

# ======================================================================================
# Parameters (edit here)
# ======================================================================================
PREV_REV = "a38b7ab"                        # 2.12.0
PREV_DIR_DEFAULT = None                     # None: a git worktree of PREV_REV in the temp folder (made if missing)
N_CONFLICT = 10                             # A: trials per version (half silent, half http neighbours)
N_LATENCY = 10                              # B: paired trials
N_RESTART = 5                               # C: trials per version
ZOMBIE_WAIT_S = 15                          # C: the old process must be gone this long after Restart
LAUNCH_TIMEOUT_S = 200
VERSIONS = {"previous": "2.12.0", "current": "2.13.0"}
FIG_DPI = 300
FONT_SIZE = 7
BAR_WIDTH = 0.22
COLORS = {"previous": "#9aa3b2", "current": "#0284c7", "fail": "#e11d48", "ok": "#10b981"}

import argparse  # noqa: E402
import csv  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import socket  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402
import tempfile  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
import urllib.error  # noqa: E402
import urllib.request  # noqa: E402
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402
from pathlib import Path  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "benchmarks" / "results"
PY = str(ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))
HOST = "127.0.0.1"
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# ======================================================================================
# Helpers
# ======================================================================================

def port_free(port: int) -> bool:
    with socket.socket() as s:
        try:
            s.bind((HOST, port))
            return True
        except OSError:
            return False


def free_base() -> int:
    """P such that P..P+9 are free (both versions' candidate ports)."""
    for _ in range(500):
        with socket.socket() as s:
            s.bind((HOST, 0))
            p = s.getsockname()[1]
        if p + 9 < 65536 and all(port_free(p + d) for d in range(10)):
            return p
    raise RuntimeError("no free port range")


def instance(port: int, timeout: float = 1.0) -> dict | None:
    try:
        with OPENER.open(f"http://{HOST}:{port}/api/system/instance", timeout=timeout) as r:
            data = json.loads(r.read())
            return data if data.get("app") == "ReviewHunter" else None
    except (OSError, ValueError):
        return None


def post(port: int, path: str, origin: str | None = None) -> int | None:
    headers = {"Content-Type": "application/json", **({"Origin": origin} if origin else {})}
    req = urllib.request.Request(f"http://{HOST}:{port}{path}", data=b"{}", method="POST", headers=headers)
    try:
        with OPENER.open(req, timeout=5) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError:
        return None


def served_port(base: int, code_root: Path, home: Path) -> int | None:
    """Port where a ReviewHunter of this code and library answers (P, then P+2..P+9), or None."""
    for port in [base, *range(base + 2, base + 10)]:
        if port_free(port):
            continue
        info = instance(port)
        if not info:
            continue
        lib = info.get("library")
        if lib and os.path.normcase(lib) != os.path.normcase(str(home.resolve())):
            continue
        if os.path.normcase(info.get("root", "")) == os.path.normcase(str(code_root)):
            return port
    return None


def wait_free(port: int, timeout: float = 30) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        if port_free(port):
            return True
        time.sleep(0.2)
    return False


def alive(pid: int) -> bool:
    if os.name == "nt":
        import ctypes

        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, int(pid))   # QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        code = ctypes.c_ulong()
        ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        ctypes.windll.kernel32.CloseHandle(handle)
        return code.value == 259                                              # STILL_ACTIVE
    try:
        os.kill(int(pid), 0)
        return True
    except OSError:
        return False


def kill_own(pid: int) -> None:
    """End a benchmark server that did not exit (only our own processes: checked by command line)."""
    if not alive(pid):
        return
    if os.name == "nt":
        out = subprocess.run(["powershell", "-NoProfile", "-Command",
                              f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine"],
                             capture_output=True, text=True, timeout=30).stdout
        if "doi_hunter_web" in out:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=30)
    else:
        os.kill(int(pid), 9)


def env_for(home: Path, port: int) -> dict:
    env = {**os.environ, "REVIEWHUNTER_HOME": str(home), "REVIEWHUNTER_PORT": str(port),
           "REVIEWHUNTER_NO_SHORTCUTS": "1", "REVIEWHUNTER_NO_HTTPS": "1", "REVIEWHUNTER_NO_DIALOGS": "1",
           "PYTHONIOENCODING": "utf-8"}
    env.pop("REVIEWHUNTER_PAPERS_DIR", None)
    return env


def launch(code_root: Path, env: dict) -> tuple[int, float, str]:
    t0 = time.perf_counter()
    out = subprocess.run([PY, "-m", "doi_hunter_web.launcher", "--no-browser", "--no-shortcuts"], cwd=code_root,
                         env=env, capture_output=True, text=True, timeout=LAUNCH_TIMEOUT_S)
    text = (out.stdout + out.stderr).strip().replace("\n", " | ").replace(str(Path(tempfile.gettempdir())), "<tmp>")
    return out.returncode, time.perf_counter() - t0, text[-300:]                # no local paths in the CSVs


class Neighbour:
    """Another program on the port: 'silent' (accepts, never answers) or 'http' (answers 404)."""

    def __init__(self, kind: str, port: int):
        self.kind, self.port = kind, port
        if kind == "silent":
            self.sock = socket.socket()
            self.sock.bind((HOST, port))
            self.sock.listen()
        else:
            class H(BaseHTTPRequestHandler):
                def do_GET(self):
                    self.send_response(404)
                    self.send_header("Content-Type", "text/html")
                    self.end_headers()
                    self.wfile.write(b"<h1>Not Found</h1>")

                do_POST = do_GET

                def log_message(self, *a):
                    pass

            class S(ThreadingHTTPServer):
                def server_bind(self):
                    import socketserver

                    socketserver.TCPServer.server_bind(self)
                    self.server_name, self.server_port = "localhost", self.server_address[1]

            self.srv = S((HOST, port), H)
            threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def still_running(self) -> bool:
        try:
            with socket.create_connection((HOST, self.port), timeout=3):
                pass
        except OSError:
            return False
        if self.kind == "http":
            try:
                OPENER.open(f"http://{HOST}:{self.port}/", timeout=3)
            except urllib.error.HTTPError as e:
                return e.code == 404
            except OSError:
                return False
        return True

    def close(self) -> None:
        if self.kind == "silent":
            self.sock.close()
        else:
            self.srv.shutdown()
            self.srv.server_close()


def write_csv(name: str, rows: list[dict]) -> None:
    RESULTS.mkdir(parents=True, exist_ok=True)
    with open(RESULTS / name, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    print(f"wrote {RESULTS / name} ({len(rows)} rows)")


# ======================================================================================
# Measure
# ======================================================================================

def measure(prev_dir: Path) -> int:
    roots = {"previous": prev_dir.resolve(), "current": ROOT}
    for v, r in roots.items():
        ver = (r / "doi_hunter_web" / "__init__.py").read_text(encoding="utf-8")
        assert VERSIONS[v] in ver, f"{v}: {r} is not {VERSIONS[v]}"
    work = Path(tempfile.mkdtemp(prefix="rh-bench-O-"))

    # ---------------------------------------------------------------- A: port conflict
    rows_a = []
    for i in range(N_CONFLICT):
        kind = "silent" if i % 2 == 0 else "http"
        order = ["previous", "current"] if i % 2 == 0 else ["current", "previous"]
        for v in order:
            home, base = work / f"A{i}-{v}", free_base()
            nb = Neighbour(kind, base)
            try:
                rc, secs, out = launch(roots[v], env_for(home, base))
                port = served_port(base, roots[v], home) if rc == 0 else None
                rows_a.append({"trial": i, "version": v, "neighbour": kind, "exit_code": rc,
                               "started": int(rc == 0 and port is not None), "seconds": round(secs, 3),
                               "port_offset": "" if port is None else port - base,
                               "neighbour_untouched": int(nb.still_running()), "output": out})
                print(f"A {i} {v:8s} {kind:6s} rc={rc} {secs:5.1f}s port={port}")
                if port:
                    post(port, "/api/system/shutdown")
                    wait_free(port)
            finally:
                nb.close()
    write_csv("O_conflict_start.csv", rows_a)

    # ---------------------------------------------------------------- B: no conflict
    rows_b = []
    for i in range(N_LATENCY):
        order = ["previous", "current"] if i % 2 == 0 else ["current", "previous"]
        for v in order:
            home, base = work / f"B{i}-{v}", free_base()
            rc, secs, out = launch(roots[v], env_for(home, base))
            port = served_port(base, roots[v], home) if rc == 0 else None
            rows_b.append({"trial": i, "version": v, "first": int(v == order[0]), "exit_code": rc,
                           "seconds": round(secs, 3), "on_preferred_port": int(port == base), "output": out})
            print(f"B {i} {v:8s} rc={rc} {secs:5.2f}s port={port}")
            if port:
                post(port, "/api/system/shutdown")
                wait_free(port)
    write_csv("O_start_latency.csv", rows_b)

    # ---------------------------------------------------------------- C: restart with an open app page
    from websockets.sync.client import connect

    rows_c = []
    for i in range(N_RESTART):
        order = ["previous", "current"] if i % 2 == 0 else ["current", "previous"]
        for v in order:
            home, base = work / f"C{i}-{v}", free_base()
            rc, secs, out = launch(roots[v], env_for(home, base))
            port = served_port(base, roots[v], home) if rc == 0 else None
            if not port:
                rows_c.append({"trial": i, "version": v, "restarted": 0, "restart_seconds": "",
                               "old_process_lingers": "", "output": out})
                continue
            old = instance(port)["pid"]
            origin = f"http://{HOST}:{port}"
            # An open app page = a client connected to /ws/jobs, kept open (never closed by us) until the
            # zombie check is done.
            with connect(f"ws://{HOST}:{port}/ws/jobs", origin=origin, open_timeout=10, proxy=None) as ws:
                ws.recv(timeout=5)                               # the server's hello: the page is live
                t0 = time.perf_counter()
                status = post(port, "/api/system/restart", origin)
                new, restart_s = None, ""
                while time.perf_counter() - t0 < 90:
                    p2 = served_port(base, roots[v], home)
                    info = instance(p2) if p2 else None
                    if info and info["pid"] != old:
                        new, restart_s = info["pid"], round(time.perf_counter() - t0, 3)
                        port = p2
                        break
                    time.sleep(0.3)
                while time.perf_counter() - t0 < ZOMBIE_WAIT_S:
                    time.sleep(0.25)
                lingers = alive(old)
            rows_c.append({"trial": i, "version": v, "restart_status": status, "restarted": int(new is not None),
                           "restart_seconds": restart_s, "old_process_lingers": int(lingers), "output": out})
            print(f"C {i} {v:8s} restarted={new is not None} {restart_s}s lingers={lingers}")
            post(port, "/api/system/shutdown")
            wait_free(port)
            kill_own(old)
            if new:
                time.sleep(1)
                kill_own(new)
    write_csv("O_restart_ws.csv", rows_c)
    print(f"work folder (temporary libraries): {work}")
    return 0


# ======================================================================================
# Plot + statistics
# ======================================================================================

def _time_test(a, b, paired: bool):
    """Shapiro-Wilk decides parametric vs rank test. Returns (test name, p, shapiro p values)."""
    from scipy import stats

    if paired:
        d = [x - y for x, y in zip(a, b)]
        sh = stats.shapiro(d).pvalue if len(d) >= 3 else float("nan")
        if sh > 0.05:
            return "paired t-test", stats.ttest_rel(a, b).pvalue, f"differences {sh:.3f}"
        return "Wilcoxon signed-rank", stats.wilcoxon(a, b).pvalue, f"differences {sh:.3f}"
    sa = stats.shapiro(a).pvalue if len(a) >= 3 else float("nan")
    sb = stats.shapiro(b).pvalue if len(b) >= 3 else float("nan")
    if sa > 0.05 and sb > 0.05:
        return "Welch t-test", stats.ttest_ind(a, b, equal_var=False).pvalue, f"{sa:.3f} / {sb:.3f}"
    return "Mann-Whitney U", stats.mannwhitneyu(a, b, alternative="two-sided").pvalue, f"{sa:.3f} / {sb:.3f}"


def _fmt_p(p: float) -> str:
    return "p < 0.001" if p < 0.001 else f"p = {p:.3f}"


def plot() -> int:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import numpy as np
    import pandas as pd
    from scipy import stats

    plt.rcParams.update({"font.size": FONT_SIZE, "axes.spines.top": False, "axes.spines.right": False,
                         "font.family": "DejaVu Sans", "svg.fonttype": "none", "axes.linewidth": 0.6,
                         "xtick.major.width": 0.6, "ytick.major.width": 0.6})
    a = pd.read_csv(RESULTS / "O_conflict_start.csv")
    b = pd.read_csv(RESULTS / "O_start_latency.csv")
    c = pd.read_csv(RESULTS / "O_restart_ws.csv")
    vs = ["previous", "current"]
    labels = [f"{VERSIONS[v]}\n({v})" for v in vs]
    stats_rows = []

    def q(x):
        x = np.asarray(x, float)
        return f"{np.median(x):.2f} [{np.percentile(x, 25):.2f}-{np.percentile(x, 75):.2f}]"

    fig, axes = plt.subplots(1, 4, figsize=(7.2, 2.25), gridspec_kw={"width_ratios": [1, 1.15, 1.15, 1]})

    # A1: started under a port conflict
    ax = axes[0]
    k = [int(a[a.version == v].started.sum()) for v in vs]
    n = [int((a.version == v).sum()) for v in vs]
    ax.bar(range(2), [x / m for x, m in zip(k, n)], width=BAR_WIDTH, color=[COLORS[v] for v in vs])
    for i, (x, m) in enumerate(zip(k, n)):
        ax.text(i, x / m + 0.03, f"{x}/{m}", ha="center", va="bottom")
    p_a = stats.fisher_exact([[k[0], n[0] - k[0]], [k[1], n[1] - k[1]]]).pvalue
    ax.set_title(f"A  Starts with port taken\nFisher {_fmt_p(p_a)}", loc="left", fontsize=FONT_SIZE)
    ax.set_ylim(0, 1.18)
    ax.set_xlim(-0.6, 1.6)
    ax.set_ylabel("fraction of launches")
    ax.set_xticks(range(2), labels)
    untouched = [int(a[a.version == v].neighbour_untouched.sum()) for v in vs]
    stats_rows.append({"panel": "A", "measure": "started with the preferred port taken", "previous": f"{k[0]}/{n[0]}",
                       "current": f"{k[1]}/{n[1]}", "test": "Fisher exact (2x2)", "p": p_a, "assumption_check":
                       "independent trials (fresh library + port each)", "note": f"neighbour untouched {untouched[0]}/{n[0]} vs {untouched[1]}/{n[1]}"})

    # A2: time to outcome under conflict (failure for previous, ready for current)
    ax = axes[1]
    rng = np.random.default_rng(0)
    for i, v in enumerate(vs):
        d = a[a.version == v]
        for kind, marker in (("silent", "o"), ("http", "s")):
            y = d[d.neighbour == kind].seconds.to_numpy()
            x = i + rng.uniform(-0.12, 0.12, len(y))
            colors = [COLORS["ok"] if s else COLORS["fail"] for s in d[d.neighbour == kind].started]
            ax.scatter(x, y, s=9, marker=marker, c=colors, linewidths=0, alpha=0.9)
        ax.hlines(d.seconds.median(), i - 0.2, i + 0.2, color="#111827", lw=0.8)
    test, p_t, sh = _time_test(a[a.version == "previous"].seconds.tolist(), a[a.version == "current"].seconds.tolist(), False)
    ax.set_title(f"Time to outcome\n{test} {_fmt_p(p_t)}", loc="left", fontsize=FONT_SIZE)
    xt, xl = list(range(2)), [VERSIONS["previous"], f"{VERSIONS['current']}\nrun 1"]
    rerun_path = RESULTS / "O_conflict_start_rerun_partial.csv"
    if rerun_path.exists():          # 2.13.0 after the probe fix (partial rerun): hollow markers, third column
        rr = pd.read_csv(rerun_path)
        rr = rr[rr.version == "current"]
        for kind, marker in (("silent", "o"), ("http", "s")):
            y = rr[rr.neighbour == kind].seconds.to_numpy()
            ax.scatter(2 + rng.uniform(-0.12, 0.12, len(y)), y, s=9, marker=marker, facecolors="none",
                       edgecolors=COLORS["ok"], linewidths=0.6)
        ax.hlines(rr.seconds.median(), 1.8, 2.2, color="#111827", lw=0.8)
        xt.append(2)
        xl.append(f"{VERSIONS['current']}\nfixed (n={len(rr)})")
        for kind in ("silent", "http"):
            sk = rr[rr.neighbour == kind].seconds
            stats_rows.append({"panel": "A", "measure": f"2.13.0 after the probe fix, {kind} program (s), median [range]",
                               "previous": "", "current": f"{sk.median():.2f} [{sk.min():.2f}-{sk.max():.2f}] (n={len(sk)})",
                               "test": "descriptive (partial rerun)", "p": float("nan"),
                               "assumption_check": "", "note": "rerun stopped by the host at trial A5 (low memory)"})
    ax.set_xticks(xt, xl)
    ax.set_ylabel("launcher wall time (s)")
    ax.set_ylim(0, max(a.seconds) * 1.15)
    ax.scatter([], [], s=9, marker="o", c="#6b7280", label="silent program")
    ax.scatter([], [], s=9, marker="s", c="#6b7280", label="HTTP program")
    ax.scatter([], [], s=9, marker="o", c=COLORS["ok"], label="started")
    ax.scatter([], [], s=9, marker="o", c=COLORS["fail"], label="refused")
    ax.legend(frameon=False, fontsize=FONT_SIZE - 1.5, loc="upper right", handletextpad=0.2, borderaxespad=0)
    stats_rows.append({"panel": "A", "measure": "launcher time to outcome, port taken (s), median [IQR]",
                       "previous": q(a[a.version == "previous"].seconds), "current": q(a[a.version == "current"].seconds),
                       "test": test, "p": p_t, "assumption_check": f"Shapiro-Wilk p {sh}",
                       "note": "previous: time until it refuses; current: time until the server answers"})

    # B: no conflict, paired start latency
    ax = axes[2]
    pb = b.pivot(index="trial", columns="version", values="seconds")
    for _, r in pb.iterrows():
        ax.plot([0, 1], [r["previous"], r["current"]], color="#cbd5e1", lw=0.6, zorder=1)
    for i, v in enumerate(vs):
        ax.scatter(np.full(len(pb), i), pb[v], s=10, color=COLORS[v], zorder=2, linewidths=0)
        ax.hlines(pb[v].median(), i - 0.2, i + 0.2, color="#111827", lw=0.8, zorder=3)
    test_b, p_b, sh_b = _time_test(pb["previous"].tolist(), pb["current"].tolist(), True)
    diff = (pb["current"] - pb["previous"]).median()
    ax.set_title(f"B  Cold start, port free: {diff:+.2f} s\n{test_b} {_fmt_p(p_b)}", loc="left", fontsize=FONT_SIZE)
    ax.set_xticks(range(2), labels)
    ax.set_ylabel("launcher wall time (s)")
    ax.set_ylim(0, max(b.seconds) * 1.15)
    stats_rows.append({"panel": "B", "measure": "cold start, free port (s), median [IQR]", "previous": q(pb["previous"]),
                       "current": q(pb["current"]), "test": test_b, "p": p_b, "assumption_check": f"Shapiro-Wilk p {sh_b}",
                       "note": f"paired by trial, order alternated; median difference current-previous {diff:+.3f} s; "
                               f"exit 0 {int((b.exit_code == 0).sum())}/{len(b)}"})

    # C: restart with the app page open
    ax = axes[3]
    lc = [int(c[c.version == v].old_process_lingers.fillna(0).sum()) for v in vs]
    nc = [int((c.version == v).sum()) for v in vs]
    rs = [int(c[c.version == v].restarted.sum()) for v in vs]
    ax.bar(range(2), [x / m for x, m in zip(lc, nc)], width=BAR_WIDTH, color=[COLORS[v] for v in vs])
    for i, (x, m) in enumerate(zip(lc, nc)):
        ax.text(i, x / m + 0.03, f"{x}/{m}", ha="center", va="bottom")
    p_c = stats.fisher_exact([[lc[0], nc[0] - lc[0]], [lc[1], nc[1] - lc[1]]]).pvalue
    ax.set_title(f"C  Old server left after Restart\n(app open), Fisher {_fmt_p(p_c)}", loc="left", fontsize=FONT_SIZE)
    ax.set_ylim(0, 1.18)
    ax.set_xlim(-0.6, 1.6)
    ax.set_ylabel(f"fraction alive {ZOMBIE_WAIT_S} s later")
    ax.set_xticks(range(2), labels)
    times = {v: c[(c.version == v) & (c.restarted == 1)].restart_seconds.astype(float).tolist() for v in vs}
    test_c, p_tc, sh_c = (_time_test(times["previous"], times["current"], False)
                          if all(len(t) >= 3 for t in times.values()) else ("n/a", float("nan"), ""))
    stats_rows.append({"panel": "C", "measure": f"old process still alive {ZOMBIE_WAIT_S} s after Restart",
                       "previous": f"{lc[0]}/{nc[0]}", "current": f"{lc[1]}/{nc[1]}", "test": "Fisher exact (2x2)",
                       "p": p_c, "assumption_check": "independent trials", "note": f"restarted {rs[0]}/{nc[0]} vs {rs[1]}/{nc[1]}"})
    stats_rows.append({"panel": "C", "measure": "restart time until a new process serves (s), median [IQR]",
                       "previous": q(times["previous"]) if times["previous"] else "", "current": q(times["current"]) if times["current"] else "",
                       "test": test_c, "p": p_tc, "assumption_check": f"Shapiro-Wilk p {sh_c}", "note": ""})

    fig.text(0.0, -0.04, f"Complete run: {VERSIONS['current']} before two fixes it led to (restart wait, "
             "silent-port probe); third column of A2: partial rerun after them. Fresh library and port per trial.",
             fontsize=FONT_SIZE - 1, color="#4b5563", ha="left", va="top")
    fig.tight_layout(w_pad=1.6)
    for ext in ("png", "pdf", "svg"):
        fig.savefig(RESULTS / f"O_port_fallback.{ext}", dpi=FIG_DPI, bbox_inches="tight")
    with open(RESULTS / "O_statistics.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(stats_rows[0]))
        w.writeheader()
        w.writerows(stats_rows)
    for r in stats_rows:
        print(f"{r['panel']}  {r['measure']}: {r['previous']} vs {r['current']}  {r['test']} p={r['p']:.4g}  ({r['note']})")
    return 0


def previous_worktree(path: str | None) -> Path:
    """The previous version's code: the folder given, or a git worktree of PREV_REV in the temp folder."""
    if path:
        return Path(path)
    wt = Path(tempfile.gettempdir()) / f"rh-prev-{PREV_REV}"
    if not (wt / "doi_hunter_web").is_dir():
        subprocess.run(["git", "-C", str(ROOT), "worktree", "add", "-f", str(wt), PREV_REV], check=True)
    return wt


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("measure")
    m.add_argument("--prev", default=PREV_DIR_DEFAULT,
                   help=f"folder with the code of {PREV_REV} ({VERSIONS['previous']}); default: a git worktree in the temp folder")
    sub.add_parser("plot")
    args = ap.parse_args()
    sys.exit(measure(previous_worktree(args.prev)) if args.cmd == "measure" else plot())
