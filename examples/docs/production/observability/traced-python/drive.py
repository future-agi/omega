"""Runs traced_in_process.py from this checkout: no argument prints the page's output; a path argument writes the spans there and reads them back.

Run with python3 -I. The checkout's omega_client source is put on the path explicitly, as an installed package would be.
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[4] / "sdks" / "python" / "omega_client" / "src"), str(HERE)]
sys.dont_write_bytecode = True

import traced_in_process  # noqa: E402

if len(sys.argv) > 1:
    traced_in_process.write_to_file(sys.argv[1])
    traced_in_process.read_from_file(sys.argv[1])
else:
    traced_in_process.main()
