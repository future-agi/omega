"""Scores a generation's answers.txt against the private labels and writes results.json."""
import json
import sys
from pathlib import Path

gen_dir = Path(sys.argv[sys.argv.index("--gen-dir") + 1])
labels = Path(__file__).parent.parent.joinpath("private", "labels.json")
expected = json.loads(labels.read_text())
answers = gen_dir.joinpath("answers.txt").read_text().split()
correct = sum(1 for got, want in zip(answers, expected) if got == want)
results = {"accuracy": correct / len(expected), "errors": len(expected) - correct}
gen_dir.joinpath("results.json").write_text(json.dumps(results))
