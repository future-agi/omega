"""provision_cli.py answers one fixed code when its interpreter lacks psycopg.

Run: python test_provision_cli_lacks_psycopg.py     (an interpreter without psycopg; with psycopg installed the checks print NOT_RUN)

Checks:
  CLI-LACKS-PSYCOPG-CODE       provision and erase print exactly {"ok": false, "code": "interpreter_lacks_psycopg"} on stdout and exit non-zero
  CLI-LACKS-PSYCOPG-QUIET      stderr carries no traceback, path or module text
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILED = []


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (("  " + detail) if detail and not condition else ""), flush=True)
    if not condition:
        FAILED.append(name)


def has_psycopg():
    return subprocess.run([sys.executable, "-I", "-c", "import psycopg"], capture_output=True).returncode == 0


def run(*args):
    with tempfile.TemporaryDirectory() as home:
        env = {"PATH": os.environ.get("PATH", ""), "HOME": home}
        return subprocess.run([sys.executable, "-I", "-B", str(HERE / "provision_cli.py"), *args], env=env, capture_output=True, text=True)


def main():
    if has_psycopg():
        print("NOT_RUN CLI-LACKS-PSYCOPG-CODE  this interpreter has psycopg")
        print("NOT_RUN CLI-LACKS-PSYCOPG-QUIET  this interpreter has psycopg")
        return 0
    answers = [run("provision", "--deployment", "/d", "--uri-out", "/tmp/never-written"), run("erase", "--deployment", "/d")]
    check("CLI-LACKS-PSYCOPG-CODE", all(a.returncode != 0 and a.stdout.strip() != "" and json.loads(a.stdout) == {"ok": False, "code": "interpreter_lacks_psycopg"} for a in answers),
          repr([(a.returncode, a.stdout) for a in answers]))
    check("CLI-LACKS-PSYCOPG-QUIET", all(a.stderr == "" for a in answers), repr([a.stderr[:200] for a in answers]))
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
