"""The provision lock installs as documented: the exact pip command in a fresh CPython 3.12 venv, and wheels for every platform the docs name.

Run: OMEGA_CLOUD_PROCESS_TESTS=1 python test_provision_lock_install.py     (needs network access to a Python package index; real pip, no mocks)
Without OMEGA_CLOUD_PROCESS_TESTS=1 the suite prints NOT_RUN and exits 0 without checking anything.

Checks:
  LOCK-INSTALL-DOCUMENTED-COMMAND   the command from docs/public-docs/deploy/frameworks/langgraph.md, run from the repo root in a fresh venv, exits 0
  LOCK-HELPER-IMPORTS               that venv imports psycopg and omega_bridge.provision_cli with sdks/python on the path
  LOCK-WHEELS-<platform>            `pip download` with the tag set a host of that platform accepts finds every pinned wheel with a matching hash
  LOCK-NO-SQLITE-VEC                the lock leaves out sqlite-vec, which publishes no musllinux wheel
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PYTHON_ROOT = HERE.parent
REPO_ROOT = PYTHON_ROOT.parent.parent
LOCK = "sdks/python/omega_bridge/fixtures/langgraph-python/requirements-provision.lock"
DOCS_PAGE = REPO_ROOT / "docs/public-docs/deploy/frameworks/langgraph.md"
GATE = "OMEGA_CLOUD_PROCESS_TESTS"
FAILED = []
SEEN = []
# A host accepts its own tag and the older ones of the same family, and pip's --platform matches exact tags only.
PLATFORMS = {
    "MUSLLINUX-X86_64": ("musllinux_1_2_x86_64", "musllinux_1_1_x86_64"),
    "MUSLLINUX-AARCH64": ("musllinux_1_2_aarch64", "musllinux_1_1_aarch64"),
    "MANYLINUX-X86_64": ("manylinux_2_28_x86_64", "manylinux_2_17_x86_64", "manylinux2014_x86_64"),
    "MANYLINUX-AARCH64": ("manylinux_2_28_aarch64", "manylinux_2_17_aarch64", "manylinux2014_aarch64"),
}
EXPECTED = ("LOCK-INSTALL-DOCUMENTED-COMMAND", "LOCK-HELPER-IMPORTS", *("LOCK-WHEELS-" + key for key in PLATFORMS), "LOCK-NO-SQLITE-VEC")


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (("  " + detail) if detail and not condition else ""), flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def run(args, cwd, timeout=900):
    done = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    tail = " | ".join((done.stdout + done.stderr).strip().splitlines()[-2:])[-400:]
    print("  rc=%d  %s" % (done.returncode, tail), flush=True)
    return done.returncode, tail


def documented_install_args():
    """The pip arguments exactly as the docs fence shows them, read from the page so the two cannot drift."""
    text = DOCS_PAGE.read_text(encoding="utf-8")
    match = re.search(r"```sh\n(pip install [^`]*?requirements-provision\.lock)\n```", text)
    assert match, "the provision-lock install fence is missing from " + str(DOCS_PAGE)
    return match.group(1).replace("\\\n", " ").split()[1:]


def main():
    lock_text = (REPO_ROOT / LOCK).read_text(encoding="utf-8")
    documented = documented_install_args()
    assert documented == ["install", "--require-hashes", "--only-binary", ":all:", "--no-deps", "-r", LOCK], documented
    with tempfile.TemporaryDirectory() as directory:
        venv = Path(directory) / "venv"
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        python = str(venv / "bin" / "python")
        pip = str(venv / "bin" / "pip")
        print("documented install", flush=True)
        code, tail = run([pip, *documented], REPO_ROOT)
        check("LOCK-INSTALL-DOCUMENTED-COMMAND", code == 0, tail)
        print("helper imports", flush=True)
        code, tail = run([python, "-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import psycopg; import omega_bridge.provision_cli", str(PYTHON_ROOT)], REPO_ROOT)
        check("LOCK-HELPER-IMPORTS", code == 0, tail)
        for key, tags in PLATFORMS.items():
            print("wheels for " + key, flush=True)
            target = Path(directory) / ("wheels-" + key)
            platform_args = [argument for tag in tags for argument in ("--platform", tag)]
            code, tail = run([pip, "download", "--only-binary", ":all:", "--no-deps", "--require-hashes", "--python-version", "3.12", "--implementation", "cp",
                              "--abi", "cp312", *platform_args, "-d", str(target), "-r", LOCK], REPO_ROOT)
            check("LOCK-WHEELS-" + key, code == 0, tail)
    names = {line.split("==")[0].strip().lower() for line in lock_text.splitlines() if "==" in line and not line.lstrip().startswith("#")}
    check("LOCK-NO-SQLITE-VEC", "sqlite-vec" not in names and "sqlite_vec" not in names and "sqlite-vec" not in lock_text.lower())
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False, "not reached")
    return 1 if FAILED else 0


if __name__ == "__main__":
    if os.environ.get(GATE) != "1":
        print("NOT_RUN: set %s=1 to run the provision-lock install check (it installs from a Python package index)" % GATE)
        sys.exit(0)
    sys.exit(main())
