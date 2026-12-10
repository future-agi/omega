"""The Postgres read helper is for tests only: no product module may import it.

Run: python test_pg_reads_is_test_only.py     (deterministic: reads source files with ast, no database)
"""
from __future__ import annotations

import ast
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
HELPER = "_pg_reads"


def imports_helper(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            if any(alias.name.split(".")[-1] == HELPER and alias.name in (HELPER, "omega_bridge." + HELPER)
                   for alias in node.names):
                return True
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if module in (HELPER, "omega_bridge." + HELPER):
                return True
            if module in ("", "omega_bridge") and any(alias.name == HELPER for alias in node.names):
                return True
    return False


def product_modules():
    for path in sorted(HERE.rglob("*.py")):
        if path.name.startswith("test_") or path.name == HELPER + ".py":
            continue
        yield path


def main():
    scanned, offenders = 0, []
    for path in product_modules():
        scanned += 1
        try:
            tree = ast.parse(path.read_bytes(), filename=str(path))
        except SyntaxError:
            offenders.append(str(path.relative_to(HERE)) + " (unparseable)")
            continue
        if imports_helper(tree):
            offenders.append(str(path.relative_to(HERE)))
    ok = scanned > 0 and not offenders
    print(("PASS " if ok else "FAIL ") + "PG-READS-IMPORTED-ONLY-BY-TESTS (" + str(scanned) + " non-test modules scanned)")
    for offender in offenders:
        print("  imports " + HELPER + ": " + offender)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
