"""Runs evaluate_from_code.py from this checkout: local examples, then, with OMEGA_URL and OMEGA_TOKEN set and an entry
id as argv[1], the dataset and the experiment steps. The token comes from the environment, not the command line.

Run with python3 -I. The checkout's omega_client source is put on the path explicitly, as an installed package would be.
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[4] / "sdks" / "python" / "omega_client" / "src"), str(HERE)]
sys.dont_write_bytecode = True

import evaluate_from_code as example  # noqa: E402
from omega_client import NotFoundError, connect  # noqa: E402


def ensure_dataset(url, token):
    """A fresh serve has no "arithmetic" dataset: adding its first row makes it."""
    client = connect(url, token)
    try:
        client.datasets.get("arithmetic")
    except NotFoundError:
        client.datasets.add_row("arithmetic", {"input": "2+2", "output": "4"})
        client.datasets.add_row("arithmetic", {"input": "3+3", "output": "6"})


print(example.score_local_examples())
url, token = os.environ.get("OMEGA_URL"), os.environ.get("OMEGA_TOKEN")
if url and token and len(sys.argv) > 1:
    ensure_dataset(url, token)
    print(example.score_a_dataset(url, token))
    print(example.start_and_wait(url, token, sys.argv[1]))
