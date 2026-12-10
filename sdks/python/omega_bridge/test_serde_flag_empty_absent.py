"""The serde restriction flag set to the empty string gives the same answer as an absent flag: both refuse the start.

The host sets OMEGA_BRIDGE_SERDE_RESTRICTED last to exactly "0" or "1" on every bridge child. The proxy rule reads an empty
OMEGA_BRIDGE_* name as an absent one in bootstrap.py and _asgi_launch.py; this pins that the serde flag's own reader agrees: an empty
value and an absent one both fail closed with the same fixed message, and "0" and "1" are accepted. Deterministic, no child process.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import checkpointer_serde as C  # noqa: E402

FLAG = "OMEGA_BRIDGE_SERDE_RESTRICTED"


def outcome(environ):
    try:
        C.capture(dict(environ))
    except RuntimeError as error:
        return f"refused:{error}"
    return f"restricted={C._STATE['restricted']}"


def main() -> int:
    argparse.ArgumentParser().parse_known_args()
    failures = []
    absent = outcome({})
    empty = outcome({FLAG: ""})
    if absent != f"refused:{C.FLAG_REFUSED}":
        failures.append(f"SERDE-FLAG-ABSENT: expected the fixed refusal, got {absent!r}")
    if empty != absent:
        failures.append(f"SERDE-FLAG-EMPTY-EQUALS-ABSENT: empty gave {empty!r}, absent gave {absent!r}")
    if outcome({FLAG: "1"}) != "restricted=True" or outcome({FLAG: "0"}) != "restricted=False":
        failures.append("SERDE-FLAG-ACCEPTS: exactly \"0\" and \"1\" are accepted")
    for name in ("SERDE-FLAG-ABSENT", "SERDE-FLAG-EMPTY-EQUALS-ABSENT", "SERDE-FLAG-ACCEPTS"):
        print(("FAIL " if any(f.startswith(name + ":") for f in failures) else "PASS ") + name)
    for failure in failures:
        print(failure, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
