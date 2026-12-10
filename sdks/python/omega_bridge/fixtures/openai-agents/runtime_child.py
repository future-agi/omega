"""Cloud-only shim: model seam, then the real trusted discovery bootstrap.

Launch with actual Python -I -B, cwd=unchanged project directory. No positional
module:export is passed to the bootstrap. No registry/server/session stand-ins.
"""
import argparse
import importlib.util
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
    # Only explicitly admitted fixture and installed bridge paths enter imports.
    sys.path.insert(0, str(root))
    seam_path = Path(__file__).resolve().with_name("model_standin.py")
    spec = importlib.util.spec_from_file_location("_p51_model_standin", seam_path)
    seam = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(seam)
    seam.deny_external_network()
    seam.install_model_seam()
    sys.argv = [str(bootstrap)]
    runpy.run_path(str(bootstrap), run_name="__main__")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never emit SDK/provider exceptions, input, environment or auth material.
        print("FIXTURE_CHILD_FAILED", file=sys.stderr)
        raise SystemExit(78)
