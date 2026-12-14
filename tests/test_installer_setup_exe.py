"""The Windows setup program (ReviewHunter-Setup.exe): bundled-runtime mode of the installer and the build rules.

Nothing is installed and nothing is downloaded here: the real install, upgrade and uninstall of the built
setup program run on a clean Windows runner (job "windows / setup-exe" in .github/workflows/installer.yml).
"""
import importlib.util
import sys
from pathlib import Path

import pytest

from installer import reviewhunter_installer as setup

ROOT = Path(__file__).resolve().parents[1]


def _load_build():
    spec = importlib.util.spec_from_file_location("rh_build_setup", ROOT / "installer" / "windows" / "build_setup.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _fake_install(tmp_path: Path, home: str, linked: bool) -> Path:
    """An install folder with a bundled Python and a .venv: its Python (home) and whether it has the link file."""
    (tmp_path / "python").mkdir()
    (tmp_path / "python" / "python.exe").write_bytes(b"")
    (tmp_path / ".venv").mkdir()
    (tmp_path / ".venv" / "pyvenv.cfg").write_text(
        f"home = {home}\ninclude-system-site-packages = false\nversion = 3.12.0\n")
    if linked:
        site_packages = tmp_path / ".venv" / "Lib" / "site-packages"
        site_packages.mkdir(parents=True)
        (site_packages / setup.BUNDLED_LINK_NAME).write_text(setup.BUNDLED_LINK_TEXT)
    return tmp_path


def test_environment_made_from_the_bundled_python_is_recognised(tmp_path, monkeypatch):
    monkeypatch.setattr(setup, "IS_WINDOWS", True)
    target = _fake_install(tmp_path, str(tmp_path / "python"), True)
    assert setup.venv_uses_bundled_runtime(target)


@pytest.mark.parametrize("home, linked", [
    (r"C:\Users\someone\AppData\Roaming\uv\python\cpython-3.12", True),    # Python elsewhere: old installer
    (None, False),                                                         # right Python, link file missing
])
def test_environment_of_the_older_installer_is_replaced(tmp_path, monkeypatch, home, linked):
    monkeypatch.setattr(setup, "IS_WINDOWS", True)
    target = _fake_install(tmp_path, home or str(tmp_path / "python"), linked)
    assert not setup.venv_uses_bundled_runtime(target)


def test_no_environment_is_not_a_bundled_one(tmp_path):
    assert not setup.venv_uses_bundled_runtime(tmp_path)


def test_bundled_mode_needs_no_internet_and_no_pip(tmp_path, monkeypatch):
    """check_system must not contact the package index, and the dependency step must not run pip."""
    monkeypatch.setattr(setup, "IS_WINDOWS", True)
    target = _fake_install(tmp_path, str(tmp_path / "python"), True)
    (target / "run.py").write_text("")                # what the setup program copied: a ReviewHunter folder
    (target / "doi_hunter_web").mkdir()

    def no_network(*a, **k):
        raise AssertionError("the bundled install must not use the network")

    monkeypatch.setattr(setup, "urlopen_verified", no_network)
    installer = setup.Installer(setup.Options(target=target, source=target, bundled_runtime=True), setup.Reporter())
    monkeypatch.setattr(installer, "run_cmd", no_network)
    assert "offline" in installer.check_system()
    assert "nothing to download" in installer.install_dependencies()


def test_bundled_mode_reports_a_missing_runtime(tmp_path):
    installer = setup.Installer(setup.Options(target=tmp_path, source=tmp_path, bundled_runtime=True), setup.Reporter())
    with pytest.raises(setup.InstallError, match="bundled Python is missing"):
        installer.check_system()


def test_bundled_flag_installs_in_place_without_questions(tmp_path, monkeypatch):
    seen = {}

    def fake_cli(args, options):
        seen.update(target=options.target, source=options.source, bundled=options.bundled_runtime,
                    desktop=options.desktop_shortcut, menu=options.menu_shortcut, word=options.word_addin,
                    launch=options.launch, yes=args.yes)
        return 0

    monkeypatch.setattr(setup, "run_cli", fake_cli)
    assert setup.main(["--bundled-runtime", "--no-launch", "--no-desktop-shortcut", "--target", str(tmp_path)]) == 0
    assert seen == {"target": tmp_path.resolve(), "source": tmp_path.resolve(), "bundled": True, "desktop": False,
                    "menu": True, "word": False, "launch": False, "yes": True}


def test_stop_checks_every_port_the_app_may_use():
    from doi_hunter_web import ports

    assert list(setup.APP_PORTS) == ports.candidate_ports(8765)


def test_staged_files_exclude_secrets_and_development_folders():
    build = _load_build()
    files = {p.as_posix() for p in build.app_files()}
    assert {"run.py", "requirements.txt", "doi_hunter_web/__init__.py", "installer/reviewhunter_installer.py",
            "browser_extension/manifest.json", "scripts/setup_word_addin.ps1"} <= files
    tops = {f.split("/")[0] for f in files}
    assert not tops & (build.STAGE_EXCLUDE_TOP | {"secret", "certs", "build", "dist", ".git", ".venv", "native_host"})
    assert not [f for f in files if f.endswith((".pem", ".pyc", ".log")) or "client_secret" in f
                or f == "PROJECT_MEMORY.md"]


def test_setup_script_matches_the_installer_and_the_build():
    build = _load_build()
    iss = (ROOT / "installer" / "windows" / "ReviewHunter.iss").read_text(encoding="utf-8-sig")
    assert f'#define OutputName "{build.OUTPUT_NAME}"' in iss
    assert "PrivilegesRequired=lowest" in iss                       # no administrator rights
    assert r"DefaultDirName={localappdata}\Programs\{#AppName}" in iss  # same folder as default_install_dir()
    assert "--bundled-runtime --no-launch" in iss and rf"{{app}}\{setup.BUNDLED_RUNTIME_DIR}\python.exe" in iss
    for folder in setup.CODE_DIRS:                                   # replaced as a whole on upgrade
        assert rf'Name: "{{app}}\{folder}"' in iss
    assert r'Name: "{app}\.venv"' not in iss                         # kept: it may hold the person's added packages


def test_link_line_is_relative_to_the_environment_and_leaves_the_user_site_out():
    """The environment must stay isolated: only the bundled packages are added, by a relocatable path."""
    line = setup.BUNDLED_LINK_TEXT
    assert line.startswith("import ") and line.count("\n") == 1        # the form Python's site module executes
    assert "sys.prefix" in line and repr(setup.BUNDLED_RUNTIME_DIR) in line and ":" not in line
    source = (ROOT / "installer" / "reviewhunter_installer.py").read_text(encoding="utf-8")
    assert '"--system-site-packages"' not in source
