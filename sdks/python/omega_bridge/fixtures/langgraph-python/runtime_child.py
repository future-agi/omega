"""Cloud-only shim for an actual BUILT P3 discovery bootstrap, Python -I -B.

cwd is the unchanged project; bootstrap receives NO positional target. Importing
quickstart executes its official unguarded demo, with only model init replaced.
This shim suppresses output; it does not patch graph execution or discovery.
"""
import argparse
import contextlib
import importlib.util
import os
from pathlib import Path
import runpy
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bridge-root", required=True)
    parser.add_argument("--bootstrap", required=True)
    args = parser.parse_args()
    root = Path(args.bridge_root).resolve(strict=True)
    bootstrap = Path(args.bootstrap).resolve(strict=True)
    if bootstrap != root / "omega_bridge" / "bootstrap.py":
        raise ValueError("fixture_bootstrap_root_mismatch")
    sys.path.insert(0, str(root))
    seam_path = Path(__file__).resolve().with_name("model_standin.py")
    spec = importlib.util.spec_from_file_location("_p4b_model_standin", seam_path)
    seam = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(seam)
    seam.install_model_seam()
    sys.argv = [str(bootstrap)]
    # Parent also redirects OS stdout/stderr. No raw demo/messages escape if this
    # shim is used by the cloud kit independently of the test harness.
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        runpy.run_path(str(bootstrap), run_name="__main__")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("P4B_CHILD_SETUP_FAILED", file=sys.stderr)
        raise SystemExit(78)
