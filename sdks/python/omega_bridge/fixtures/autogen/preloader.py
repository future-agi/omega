"""Independent fixture entrypoint; not a bootstrap/registry/server replacement."""
import importlib.util
import os
from pathlib import Path
import runpy
import sys

if not sys.flags.isolated or not sys.dont_write_bytecode or len(sys.argv) != 1:
    raise SystemExit("Run preloader with -I -B and no positional target")

# This directory contains fixture support, not project modules or SDK lookalikes.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from model_seam import audit, observe_native, patch_model_constructor

spec = importlib.util.find_spec("omega_bridge.bootstrap")
if spec is None or spec.origin is None:
    raise SystemExit("Installed real omega_bridge.bootstrap is required")
bootstrap = str(Path(spec.origin).resolve())
patch_model_constructor()
observe_native()
sys.argv = [bootstrap]  # Discovery mode: deliberately no module:export target.
audit("child_start", argv=sys.argv, isolated=sys.flags.isolated,
      dont_write_bytecode=sys.dont_write_bytecode, project=os.getcwd(), bootstrap=bootstrap)
runpy.run_path(bootstrap, run_name="__main__")
