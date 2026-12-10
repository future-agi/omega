import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
GEN = HERE / "generate_paper_tables.py"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class PaperTableGeneratorTests(unittest.TestCase):
    def _run(self, manifest_path: Path, out_dir: Path):
        return subprocess.run(
            [sys.executable, "-I", str(GEN), "--manifest", str(manifest_path), "--out", str(out_dir)],
            capture_output=True,
            text=True,
        )

    def test_generates_deterministic_markdown_latex_and_json_ledger(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            rec = tdp / "MAB-SUMMARY.json"
            rec.write_text(
                json.dumps(
                    {
                        "schema": "value-free-summary/v1",
                        "label": "DEV/INTERNAL",
                        "n": 100,
                        "arm_c_mean": 76.67,
                        "arm_a_mean": 48.67,
                        "delta_pp": 28.00,
                        "ci95": [15.33, 40.33],
                        "p_value": 3.72e-05,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            rec_sha = sha256_file(rec)

            manifest = {
                "schema": "omega.paper-tables-manifest.v1",
                "generated_for": "OME-332",
                "label": "DEV / INTERNAL. No SOTA or publication claim.",
                "rows": [
                    {
                        "paper": "P2-memory",
                        "claim_id": "MAB-FC-SH-262K-ORET",
                        "benchmark": "MemoryAgentBench FactCon SH 262K (O-RET)",
                        "setting": "gpt-4o-mini reader, 100 Q x 3 reps, paired",
                        "omega_value": "76.67 (C+) vs 48.67 (shipped)",
                        "delta_ci_p": "+28.00 pp [15.33, 40.33], p=3.72e-05",
                        "control_or_baseline": "BM25 43.33-45.67; published top 82 (gpt-4o-mini)",
                        "status": "MEASURED_DEV",
                        "record_path": str(rec),
                        "record_sha256_prefix": rec_sha[:8],
                        "notes": "Reader prompt ~475 tok vs 43.3K by design; default stays OFF pending BEAM R-B1/R-B2.",
                    }
                ],
            }
            mpath = tdp / "manifest.json"
            mpath.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

            out1 = tdp / "out1"
            out2 = tdp / "out2"
            r1 = self._run(mpath, out1)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            r2 = self._run(mpath, out2)
            self.assertEqual(r2.returncode, 0, r2.stderr)

            for fname in ("MEASURED-ROWS-GENERATED.md", "paper-tables-generated.tex", "MEASURED-ROWS-LEDGER.json"):
                b1 = (out1 / fname).read_bytes()
                b2 = (out2 / fname).read_bytes()
                self.assertEqual(b1, b2, f"non-deterministic output: {fname}")

            md = (out1 / "MEASURED-ROWS-GENERATED.md").read_text(encoding="utf-8")
            tex = (out1 / "paper-tables-generated.tex").read_text(encoding="utf-8")
            ledger = json.loads((out1 / "MEASURED-ROWS-LEDGER.json").read_text(encoding="utf-8"))

            self.assertIn("DEV / INTERNAL", md)
            self.assertIn("76.67 (C+) vs 48.67 (shipped)", md)
            self.assertIn(rec_sha[:8], md)
            self.assertIn(r"\begin{table*}[htbp]", tex)
            self.assertIn(r"\begin{tabularx}{\textwidth}", tex)
            self.assertIn("MAB-FC-SH-262K-ORET", tex)
            self.assertEqual(ledger["verified_rows"], 1)
            self.assertEqual(ledger["rows"][0]["record_sha256_full"], rec_sha)

    def test_escapes_latex_special_chars_without_double_escaping(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            rec = tdp / "SUMMARY.md"
            rec.write_text("# READ DEV / INTERNAL\n", encoding="utf-8")
            mpath = tdp / "manifest.json"
            mpath.write_text(
                json.dumps(
                    {
                        "schema": "omega.paper-tables-manifest.v1",
                        "generated_for": "OME-332",
                        "label": "DEV / INTERNAL",
                        "rows": [
                            {
                                "paper": "P5-harness",
                                "claim_id": "TEX-ESC-CHECK",
                                "benchmark": "pass^4 & ~50% $10 #1 _a {b}",
                                "setting": "test",
                                "omega_value": r"0/50 -> 20/50 \ path",
                                "delta_ci_p": "p<1e-9",
                                "control_or_baseline": "n/a",
                                "status": "MEASURED_DEV",
                                "record_path": str(rec),
                                "record_sha256_prefix": sha256_file(rec)[:8],
                                "notes": "n/a",
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            out = tdp / "out_esc"
            res = self._run(mpath, out)
            self.assertEqual(res.returncode, 0, res.stderr)
            tex = (out / "paper-tables-generated.tex").read_text(encoding="utf-8")
            self.assertIn(r"pass\textasciicircum{}4 \& \textasciitilde{}50\% \$10 \#1 \_a \{b\}", tex)
            self.assertIn(r"0/50 -\textgreater{} 20/50 \textbackslash{} path", tex)
            self.assertIn(r"p\textless{}1e-9", tex)
            self.assertNotIn(r"\textbackslash\{\}", tex)

    def test_refuses_forbidden_benchmark_item_keys_in_json_record(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            bad_rec = tdp / "LEAKED-ITEMS.json"
            bad_rec.write_text(
                json.dumps({"n": 1, "items": [{"question": "secret", "gold_answer": "42"}]}) + "\n",
                encoding="utf-8",
            )
            mpath = tdp / "manifest.json"
            mpath.write_text(
                json.dumps(
                    {
                        "schema": "omega.paper-tables-manifest.v1",
                        "generated_for": "OME-332",
                        "label": "DEV / INTERNAL",
                        "rows": [
                            {
                                "paper": "P2-memory",
                                "claim_id": "BAD-ROW",
                                "benchmark": "Test",
                                "setting": "Test",
                                "omega_value": "1",
                                "delta_ci_p": "n/a",
                                "control_or_baseline": "n/a",
                                "status": "MEASURED_DEV",
                                "record_path": str(bad_rec),
                                "record_sha256_prefix": sha256_file(bad_rec)[:8],
                                "notes": "n/a",
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            res = self._run(mpath, tdp / "out_bad")
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("VALUE_FREE_VIOLATION", res.stderr)

    def test_refuses_sha256_prefix_mismatch(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            rec = tdp / "SUMMARY.md"
            rec.write_text("# READ DEV / INTERNAL\nvalue-free summary\n", encoding="utf-8")
            mpath = tdp / "manifest.json"
            mpath.write_text(
                json.dumps(
                    {
                        "schema": "omega.paper-tables-manifest.v1",
                        "generated_for": "OME-332",
                        "label": "DEV / INTERNAL",
                        "rows": [
                            {
                                "paper": "P1-architecture",
                                "claim_id": "BAD-SHA",
                                "benchmark": "Test",
                                "setting": "Test",
                                "omega_value": "n/a",
                                "delta_ci_p": "n/a",
                                "control_or_baseline": "n/a",
                                "status": "NOT_RUN",
                                "record_path": str(rec),
                                "record_sha256_prefix": "deadbeef",
                                "notes": "n/a",
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            res = self._run(mpath, tdp / "out_sha")
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("RECORD_SHA256_MISMATCH", res.stderr)

    def test_refuses_sota_claim_language_in_manifest_cells(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            rec = tdp / "SUMMARY.md"
            rec.write_text("# READ DEV / INTERNAL\n", encoding="utf-8")
            mpath = tdp / "manifest.json"
            mpath.write_text(
                json.dumps(
                    {
                        "schema": "omega.paper-tables-manifest.v1",
                        "generated_for": "OME-332",
                        "label": "DEV / INTERNAL",
                        "rows": [
                            {
                                "paper": "P2-memory",
                                "claim_id": "SOTA-CLAIM",
                                "benchmark": "MAB",
                                "setting": "262K",
                                "omega_value": "State of the art SOTA winner",
                                "delta_ci_p": "+28",
                                "control_or_baseline": "82",
                                "status": "MEASURED_DEV",
                                "record_path": str(rec),
                                "record_sha256_prefix": sha256_file(rec)[:8],
                                "notes": "n/a",
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            res = self._run(mpath, tdp / "out_sota")
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FORBIDDEN_CLAIM_WORDING", res.stderr)


if __name__ == "__main__":
    unittest.main()
