#!/usr/bin/env python3
"""Build ``dist/ReviewHunter-Setup.exe``: one file that installs ReviewHunter on any Windows 10/11 PC.

Why this design (and not a "frozen" single .exe made with PyInstaller)
    ReviewHunter restarts itself with ``python -m doi_hunter_web.launcher``, lets the browser start it
    through a helper script, serves the Word add-in and the browser connector from plain folders, and can
    add optional packages later (semantic clustering). A frozen executable breaks all four. So the setup
    program ships the app as it is, next to a complete private Python that already contains every
    dependency. Nothing is downloaded on the person's computer and no Python has to be installed there.

Steps (each prints one line; the whole build takes 1 to 3 minutes, less when the runtime is cached)
    1. stage      copy the app files tracked by git into build/setup/stage (no secrets, no dev files)
    2. runtime    a standalone Python (installed by uv) + ``pip install -r requirements.txt`` into it,
                  cached in build/setup/runtime-<hash> until requirements.txt or the Python version change
    3. check      the staged Python imports every required module and the app's server (no network)
    4. artwork    setup icon (.ico, several sizes) and wizard image from the app's own icon
    5. compile    Inno Setup (ISCC.exe) packs everything into dist/ReviewHunter-Setup.exe
    6. report     dist/ReviewHunter-Setup.json: version, size, SHA-256, file counts, timings

Needed on the BUILD computer only: uv (https://docs.astral.sh/uv) and Inno Setup 6
(``winget install JRSoftware.InnoSetup``). Run from the IDE, or double-click Build-Setup.cmd.

    python installer/windows/build_setup.py              # build
    python installer/windows/build_setup.py --fresh      # ignore the cached runtime
    python installer/windows/build_setup.py --no-compile # stop after step 4 (inspect build/setup/stage)
"""
from __future__ import annotations

# ============================================================================ PARAMETERS
PYTHON_VERSION = "3.12"            # bundled Python (keep one minor version: added packages stay compatible)
BUILD_SUBDIR = ("build", "setup")  # work folder inside the repository (git-ignored)
DIST_SUBDIR = ("dist",)            # where ReviewHunter-Setup.exe is written (git-ignored)
OUTPUT_NAME = "ReviewHunter-Setup" # must match OutputName in ReviewHunter.iss
# Top-level folders of the repository that the installed program does not need.
STAGE_EXCLUDE_TOP = {"benchmarks", "tests", "docs", "downloads", ".github"}
# Removed from the bundled Python: caches (rebuilt on first start), its own test-suite, console launchers
# (they embed the build computer's path; the app always uses "python -m ...").
RUNTIME_PRUNE_DIRS = {"__pycache__"}
RUNTIME_PRUNE_PATHS = ("Lib/test", "Lib/idlelib", "Lib/turtledemo", "Scripts")
ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)   # sizes stored in the setup icon
WIZARD_IMAGE_PX = 138              # small image at the top right of the setup window
CHECK_TIMEOUT_S = 300              # import check of the staged runtime
INNO_SETUP_HINT = "winget install -e --id JRSoftware.InnoSetup"
UV_HINT = 'powershell -c "irm https://astral.sh/uv/install.ps1 | iex"'
# ============================================================================

import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUILD = ROOT.joinpath(*BUILD_SUBDIR)
DIST = ROOT.joinpath(*DIST_SUBDIR)
STAGE = BUILD / "stage"
ISS = HERE / "ReviewHunter.iss"


def load_app_installer():
    """Import installer/reviewhunter_installer.py: its exclusion rules and module list are the reference."""
    spec = importlib.util.spec_from_file_location("reviewhunter_installer", ROOT / "installer" / "reviewhunter_installer.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module      # dataclasses look their module up while the class is created
    spec.loader.exec_module(module)
    return module


APP_INSTALLER = load_app_installer()


class BuildError(RuntimeError):
    """A build failure with an explanation a person can act on."""


def say(step: str, message: str) -> None:
    print(f"[{step}] {message}", flush=True)


def run(cmd: list, *, env: dict | None = None, cwd: Path | None = None, timeout: float | None = None) -> str:
    """Run a command and return its output; a failure shows the last lines of what it printed."""
    proc = subprocess.run([str(c) for c in cmd], cwd=str(cwd) if cwd else None, env={**os.environ, **(env or {})},
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    if proc.returncode != 0:
        tail = "\n".join((proc.stdout + "\n" + proc.stderr).strip().splitlines()[-25:])
        raise BuildError(f"Command failed ({proc.returncode}): {' '.join(str(c) for c in cmd)}\n{tail}")
    return proc.stdout


def remove_tree(path: Path) -> None:
    """Delete a folder, including read-only files (Windows refuses those by default)."""
    def on_error(func, target, _exc):
        os.chmod(target, 0o700)
        func(target)
    if path.exists():
        shutil.rmtree(path, onerror=on_error)


# ---------------------------------------------------------------------------- tools on the build computer

def find_uv() -> Path:
    found = shutil.which("uv") or next((str(p) for p in [Path.home() / ".local" / "bin" / "uv.exe",
                                                         Path.home() / ".cargo" / "bin" / "uv.exe"] if p.exists()), None)
    if not found:
        raise BuildError(f"uv was not found. Install it with:\n    {UV_HINT}")
    return Path(found)


def find_iscc() -> Path:
    """Inno Setup's command-line compiler: PATH, INNO_SETUP_DIR, then the usual install folders."""
    candidates = [shutil.which("iscc"), shutil.which("ISCC.exe")]
    folders = [os.environ.get("INNO_SETUP_DIR"),
               *(os.path.join(os.environ[k], "Inno Setup 6") for k in ("ProgramFiles(x86)", "ProgramFiles") if os.environ.get(k)),
               os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "Inno Setup 6")]
    candidates += [os.path.join(f, "ISCC.exe") for f in folders if f]
    for c in candidates:
        if c and Path(c).is_file():
            return Path(c)
    raise BuildError(f"Inno Setup 6 (ISCC.exe) was not found. Install it with:\n    {INNO_SETUP_HINT}")


# ---------------------------------------------------------------------------- 1) stage the app

def app_files() -> list[Path]:
    """Relative paths of the files to ship: tracked by git (never local data or secrets), minus dev folders."""
    try:
        out = run(["git", "-C", ROOT, "ls-files", "-z"])
        rels = [Path(p) for p in out.split("\0") if p]
    except (BuildError, OSError):     # not a git checkout (a release zip): walk the folder with the same rules
        rels = [p.relative_to(ROOT) for p in ROOT.rglob("*") if p.is_file()]
    keep = []
    for rel in rels:
        if rel.parts[0] in STAGE_EXCLUDE_TOP or APP_INSTALLER.Installer._excluded(rel):
            continue
        if (ROOT / rel).is_file():    # tracked but deleted locally: nothing to copy
            keep.append(rel)
    return keep


def stage_app() -> int:
    remove_tree(STAGE)
    files = app_files()
    for rel in files:
        dest = STAGE / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, dest)
    for required in ("run.py", "requirements.txt", "doi_hunter_web/__init__.py", "installer/reviewhunter_installer.py",
                     "browser_extension/manifest.json", "word_addin", "scripts/setup_word_addin.ps1"):
        if not (STAGE / required).exists():
            raise BuildError(f"The staged app is incomplete: {required} is missing.")
    return len(files)


# ---------------------------------------------------------------------------- 2) the bundled Python

def runtime_key() -> str:
    """Changes when the dependencies or the Python version change: the cached runtime is then rebuilt."""
    h = hashlib.sha256()
    h.update(PYTHON_VERSION.encode())
    h.update((ROOT / "requirements.txt").read_bytes())
    return h.hexdigest()[:12]


def build_runtime(fresh: bool) -> tuple[Path, bool]:
    """Standalone Python with every dependency installed. Returns (folder, reused_from_cache)."""
    runtime = BUILD / f"runtime-{runtime_key()}"
    marker = runtime / ".complete"
    if marker.exists() and not fresh:
        return runtime, True
    remove_tree(runtime)
    for old in BUILD.glob("runtime-*"):       # one cached runtime is enough
        remove_tree(old)

    # uv keeps its standalone Pythons (python-build-standalone) in its own per-user store; the build copies
    # one out of it. (A store inside the repository fails on drives without link support, such as exFAT.)
    uv = find_uv()
    env = {"UV_NO_MODIFY_PATH": "1", "UV_PYTHON_PREFERENCE": "only-managed"}
    say("runtime", f"installing a standalone Python {PYTHON_VERSION} with uv")
    run([uv, "python", "install", PYTHON_VERSION], env=env, timeout=900)
    store = Path(run([uv, "python", "dir"], env=env).strip().splitlines()[-1]).resolve()
    exe = Path(run([uv, "python", "find", PYTHON_VERSION], env=env).strip().splitlines()[-1]).resolve()
    if not exe.is_file() or store not in exe.parents:
        raise BuildError(f"uv did not return one of its own Pythons ({exe}).")
    shutil.copytree(exe.parent, runtime, symlinks=False)

    # A standalone Python is marked "externally managed" so that pip refuses to touch it: here it is ours.
    for flag in runtime.rglob("EXTERNALLY-MANAGED"):
        flag.unlink()
    py = runtime / "python.exe"
    say("runtime", "installing the dependencies of requirements.txt (the long step)")
    run([py, "-m", "pip", "install", "--no-warn-script-location", "--disable-pip-version-check", "--no-compile",
         "-r", ROOT / "requirements.txt"], cwd=ROOT, timeout=3600)

    for rel in RUNTIME_PRUNE_PATHS:
        remove_tree(runtime / rel)
    for folder in [p for p in runtime.rglob("*") if p.is_dir() and p.name in RUNTIME_PRUNE_DIRS]:
        remove_tree(folder)
    marker.write_text(runtime_key(), encoding="utf-8")
    return runtime, False


def stage_runtime(runtime: Path) -> int:
    dest = STAGE / APP_INSTALLER.BUNDLED_RUNTIME_DIR
    shutil.copytree(runtime, dest, ignore=shutil.ignore_patterns(".complete", *RUNTIME_PRUNE_DIRS))
    return sum(1 for p in dest.rglob("*") if p.is_file())


# ---------------------------------------------------------------------------- 3) check

def check_stage() -> str:
    """The staged Python must import everything the app needs, from the staged copy of the app."""
    py = STAGE / APP_INSTALLER.BUNDLED_RUNTIME_DIR / "python.exe"
    probe = ("import sys, " + ", ".join(APP_INSTALLER.REQUIRED_MODULES)
             + "; import doi_hunter_web, doi_hunter_web.server, doi_hunter_web.pdf_ingest, doi_hunter_web.insight"
             + "; import venv, tkinter, sqlite3, ssl"
             + "; print(sys.version.split()[0], doi_hunter_web.__version__)")
    home = Path(tempfile.mkdtemp(prefix="reviewhunter-build-"))
    try:   # a throw-away library and no shortcut repair: the build never touches the developer's own data
        out = run([py, "-B", "-c", probe], cwd=STAGE, timeout=CHECK_TIMEOUT_S,
                  env={"REVIEWHUNTER_HOME": str(home), "REVIEWHUNTER_NO_SHORTCUTS": "1", "PYTHONDONTWRITEBYTECODE": "1"})
    finally:
        shutil.rmtree(home, ignore_errors=True)
    return out.strip().splitlines()[-1]


# ---------------------------------------------------------------------------- 4) artwork

ARTWORK_CODE = r"""
import sys
from PIL import Image
png, ico, bmp, sizes, px = sys.argv[1], sys.argv[2], sys.argv[3], [int(s) for s in sys.argv[4].split(",")], int(sys.argv[5])
icon = Image.open(png).convert("RGBA")
icon.save(ico, format="ICO", sizes=[(s, s) for s in sizes])          # one .ico, every size Windows asks for
canvas = Image.new("RGBA", (px, px), (255, 255, 255, 255))            # wizard image: icon on white, small margin
inner = icon.resize((px - 16, px - 16), Image.LANCZOS)
canvas.alpha_composite(inner, (8, 8))
canvas.convert("RGB").save(bmp, format="BMP")
"""


def make_artwork() -> tuple[Path, Path]:
    """Setup icon and wizard image, drawn from the app icon (Pillow runs in a throw-away uv environment)."""
    png = ROOT / "doi_hunter_web" / "static" / "icons" / "icon-512.png"
    ico = STAGE / "installer" / "reviewhunter.ico"     # also the icon of the shortcuts and of "Apps" in Windows
    bmp = BUILD / "wizard-small.bmp"
    run([find_uv(), "run", "--no-project", "--with", "pillow", "python", "-c", ARTWORK_CODE, png, ico, bmp,
         ",".join(map(str, ICON_SIZES)), WIZARD_IMAGE_PX], timeout=600)
    return ico, bmp


# ---------------------------------------------------------------------------- 5) compile, 6) report

def compile_setup(version: str, ico: Path, bmp: Path) -> Path:
    DIST.mkdir(parents=True, exist_ok=True)
    out = DIST / f"{OUTPUT_NAME}.exe"
    out.unlink(missing_ok=True)
    run([find_iscc(), "/Qp", f"/DAppVersion={version}", f"/DStageDir={STAGE}", f"/DOutputDir={DIST}",
         f"/DIconFile={ico}", f"/DSmallImage={bmp}", ISS], timeout=3600)
    if not out.is_file():
        raise BuildError(f"Inno Setup reported success but {out} does not exist.")
    return out


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build the Windows setup program of ReviewHunter.")
    parser.add_argument("--fresh", action="store_true", help="rebuild the bundled Python even if it is cached")
    parser.add_argument("--no-compile", action="store_true", help="prepare build/setup/stage only (no Inno Setup)")
    args = parser.parse_args(argv)
    if os.name != "nt":
        print("The Windows setup program is built on Windows (macOS and Linux use install.sh).")
        return 2

    timings: dict[str, float] = {}
    started = time.time()

    def timed(name: str, fn, *a):
        t0 = time.time()
        result = fn(*a)
        timings[name] = round(time.time() - t0, 1)
        return result

    try:
        version = APP_INSTALLER.read_version(ROOT)
        say("build", f"ReviewHunter {version} -> {DIST / (OUTPUT_NAME + '.exe')}")
        if not args.no_compile:
            find_iscc()                                   # fail before the long steps, not after
        app_count = timed("stage", stage_app)
        say("stage", f"{app_count} app files")
        runtime, cached = timed("runtime", build_runtime, args.fresh)
        runtime_count = stage_runtime(runtime)
        say("runtime", f"{runtime_count} files" + (" (cached)" if cached else ""))
        say("check", "staged Python " + timed("check", check_stage).replace(" ", ", app "))
        ico, bmp = timed("artwork", make_artwork)
        say("artwork", "icon and wizard image ready")
        stage_mb = sum(p.stat().st_size for p in STAGE.rglob("*") if p.is_file()) / 1e6
        if args.no_compile:
            say("build", f"stage ready in {STAGE} ({stage_mb:.0f} MB); compile skipped")
            return 0
        say("compile", "Inno Setup is compressing (about a minute)")
        exe = timed("compile", compile_setup, version, ico, bmp)
        report = {
            "app": "ReviewHunter", "version": version, "file": exe.name, "size_mb": round(exe.stat().st_size / 1e6, 1),
            "sha256": sha256(exe), "python": PYTHON_VERSION, "app_files": app_count, "runtime_files": runtime_count,
            "installed_mb": round(stage_mb, 1), "runtime_cached": cached, "seconds": timings,
            "total_seconds": round(time.time() - started, 1),
        }
        (DIST / f"{OUTPUT_NAME}.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        say("done", f"{exe}  ({report['size_mb']} MB, installs {report['installed_mb']:.0f} MB, "
                    f"{report['total_seconds']} s)")
        say("done", f"SHA-256 {report['sha256']}")
        return 0
    except BuildError as e:
        print(f"\nBUILD FAILED\n{e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
