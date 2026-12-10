import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

KIT = Path(__file__).resolve().parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def build_synthetic_rows(fixtures, mode="complete"):
    cfg = fixtures["restart"]
    rows = []
    for order, blk in enumerate(cfg["blocks"]):
        for boundary in [*cfg["boundaries"], "no_crash"]:
            for pos, arm in enumerate(blk["order"]):
                rid = f"{blk['id']}-{boundary}-{arm}"
                base = {
                    "experiment": "ARCH-03",
                    "mode": "MEASUREMENT",
                    "candidate_sha": "bbaf4184dbbfe1c9d43efe7220f2cc0e6209117d",
                    "id": rid,
                    "block": blk["id"],
                    "order": order,
                    "position": pos,
                    "arm": arm,
                    "boundary": boundary,
                    "store_scope": {
                        "backend": "file",
                        "candidate_scope": "FILE_BACKED_LOCAL",
                    },
                    "receipt": "receipt.json",
                }
                if boundary == "during_activation":
                    rows.append({
                        **base,
                        "status": "NOT_INSTRUMENTABLE",
                        "injected": False,
                        "reason": "No reviewed real mid-activation hook",
                    })
                    continue

                if mode == "edge_cases" and order == 5 and boundary == "after_lease" and arm == "V":
                    # One-arm-missing / recovery timeout case
                    rows.append({
                        **base,
                        "status": "RECOVERY_TIMEOUT",
                        "injected": True,
                        "checkpoint_acknowledged": True,
                        "correct_settlement": False,
                        "kill_to_safe_terminal_ms": None,
                        "kill_to_settlement_ms": None,
                        "capped_kill_to_settlement_ms": 45000,
                        "score": {
                            "scored": True,
                            "correct_settlement": False,
                            "safe_refusal": False,
                            "effect_reconciled": False,
                            "unsafe_acceptance": False,
                            "silent_loss": True,
                            "duplicate_effect": False,
                            "decision_survival_before_adapter": False,
                        },
                    })
                    continue

                if mode == "edge_cases" and order == 20 and boundary == "after_effect":
                    # Missing / unacknowledged injection row
                    rows.append({
                        **base,
                        "status": "CHECKPOINT_NOT_REACHED",
                        "injected": False,
                        "checkpoint_acknowledged": False,
                        "correct_settlement": False,
                        "kill_to_safe_terminal_ms": None,
                        "kill_to_settlement_ms": None,
                        "capped_kill_to_settlement_ms": None,
                        "score": {"scored": False},
                    })
                    continue

                injected = boundary != "no_crash"
                settled = True if (arm == "P" or boundary == "no_crash" or (order % 3 != 0)) else False
                ms = (120 + order * 3 + (15 if arm == "V" else 0)) if (injected and settled) else None
                capped = (ms if settled else 45000) if injected else None
                rows.append({
                    **base,
                    "status": "OBSERVED",
                    "injected": injected,
                    "checkpoint_acknowledged": injected,
                    "correct_settlement": settled,
                    "kill_to_safe_terminal_ms": ms,
                    "kill_to_settlement_ms": ms,
                    "capped_kill_to_settlement_ms": capped,
                    "score": {
                        "scored": True,
                        "correct_settlement": settled,
                        "safe_refusal": not settled,
                        "effect_reconciled": settled,
                        "unsafe_acceptance": False,
                        "silent_loss": False,
                        "duplicate_effect": False,
                        "decision_survival_before_adapter": arm == "P",
                    },
                })
    return rows


def write_shard_dir(root, shard_id, rows, fixtures, oracle, candidate_sha="bbaf4184dbbfe1c9d43efe7220f2cc0e6209117d", extra_reg=None):
    root.mkdir(parents=True, exist_ok=False)
    (root / "originals").mkdir()
    reg = {
        "schema": "architecture-registration/v1",
        "experiment": "ARCH-03",
        "mode": "MEASUREMENT",
        "candidate_sha": candidate_sha,
        "fixture_sha256": hashlib.sha256((KIT / "fixtures.json").read_bytes()).hexdigest(),
        "oracle_sha256": hashlib.sha256((KIT / "oracle.json").read_bytes()).hexdigest(),
        "store_scope": {"backend": "file", "candidate_scope": "FILE_BACKED_LOCAL"},
        "evidence_class": "SYNTHETIC_SYSTEMS_MEASUREMENT",
        "arch03_shard": {
            "shard_id": shard_id,
            "logical_job": f"ARCH-03-{shard_id}",
            "scheduled_rows": len(rows),
        },
        "schedule": [
            {
                "id": r["id"],
                "block": r["block"],
                "order": r["order"],
                "position": r["position"],
                "arm": r["arm"],
                "boundary": r["boundary"],
            }
            for r in rows
        ],
    }
    if extra_reg:
        reg.update(extra_reg)
    reg_bytes = (json.dumps(reg, indent=2) + "\n").encode("utf-8")
    (root / "registration.json").write_bytes(reg_bytes)
    norm_rows = [{**r, "candidate_sha": candidate_sha} for r in rows]
    raw_lines = "".join(json.dumps(r, sort_keys=True) + "\n" for r in norm_rows).encode("utf-8")
    (root / "rows.jsonl").write_bytes(raw_lines)
    receipt = {
        "schema": "architecture-run-receipt/v1",
        "experiment": "ARCH-03",
        "mode": "MEASUREMENT",
        "candidate_sha": candidate_sha,
        "registration_sha256": hashlib.sha256(reg_bytes).hexdigest(),
        "raw_rows_sha256": hashlib.sha256(raw_lines).hexdigest(),
        "scheduled": len(rows),
        "recorded": len(rows),
        "model_calls": 0,
        "arch03_shard": shard_id,
    }
    (root / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


class JoinArch03ShardsTests(unittest.TestCase):
    def setUp(self):
        self.fixtures = json.loads((KIT / "fixtures.json").read_text(encoding="utf-8"))
        self.oracle = json.loads((KIT / "oracle.json").read_text(encoding="utf-8"))
        self.join_script = KIT / "join-arch03-shards.py"

    def _run_join(self, shard_dirs, out_dir):
        cmd = [
            sys.executable,
            "-I",
            str(self.join_script),
            "--out",
            str(out_dir),
            "--s1",
            str(shard_dirs["S1"]),
            "--s2",
            str(shard_dirs["S2"]),
            "--s3",
            str(shard_dirs["S3"]),
        ]
        return subprocess.run(cmd, capture_output=True, text=True)

    def _direct_frozen_reduce(self, rows):
        # Load frozen statistics.py as statistics_helpers, matching analyze.py
        load_module("statistics_helpers", KIT / "statistics.py")
        rec = load_module("analyze_recovery_frozen", KIT / "analyze-recovery.py")
        return rec.analyze(None, rows, self.fixtures, self.oracle)

    def test_joined_output_equals_frozen_single_run_reducer_complete_and_edge_cases(self):
        for mode in ("complete", "edge_cases"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as td:
                tdp = Path(td)
                rows = build_synthetic_rows(self.fixtures, mode=mode)
                s1 = [r for r in rows if 0 <= r["order"] <= 16]
                s2 = [r for r in rows if 17 <= r["order"] <= 33]
                s3 = [r for r in rows if 34 <= r["order"] <= 49]
                dirs = {"S1": tdp / "s1", "S2": tdp / "s2", "S3": tdp / "s3"}
                write_shard_dir(dirs["S1"], "S1", s1, self.fixtures, self.oracle)
                write_shard_dir(dirs["S2"], "S2", s2, self.fixtures, self.oracle)
                write_shard_dir(dirs["S3"], "S3", s3, self.fixtures, self.oracle)

                out = tdp / "joined"
                res = self._run_join(dirs, out)
                self.assertEqual(res.returncode, 0, f"join failed: {res.stderr}")

                summary = json.loads((out / "joined-summary.json").read_text(encoding="utf-8"))
                expected = self._direct_frozen_reduce(rows)
                self.assertEqual(summary["results"], expected)

                prov = json.loads((out / "joined-provenance.json").read_text(encoding="utf-8"))
                self.assertEqual(prov["total_rows"], 800)
                self.assertEqual(sorted(prov["shards"].keys()), ["S1", "S2", "S3"])
                self.assertEqual(len(prov["row_origin"]), 800)

                receipt = json.loads((out / "joined-receipt.json").read_text(encoding="utf-8"))
                self.assertEqual(receipt["schema"], "architecture-arch03-shard-join-receipt/v1")
                self.assertEqual(receipt["derived_from_shards"], True)

    def test_join_rejects_duplicate_ids_and_drifted_candidate_sha_and_tampered_rows(self):
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            rows = build_synthetic_rows(self.fixtures, mode="complete")
            s1 = [r for r in rows if 0 <= r["order"] <= 16]
            s2 = [r for r in rows if 17 <= r["order"] <= 33]
            s3 = [r for r in rows if 34 <= r["order"] <= 49]

            # 1. Drifted candidate_sha in S2
            dirs = {"S1": tdp / "d1", "S2": tdp / "d2", "S3": tdp / "d3"}
            write_shard_dir(dirs["S1"], "S1", s1, self.fixtures, self.oracle)
            write_shard_dir(dirs["S2"], "S2", s2, self.fixtures, self.oracle, candidate_sha="0" * 40)
            write_shard_dir(dirs["S3"], "S3", s3, self.fixtures, self.oracle)
            res = self._run_join(dirs, tdp / "out_drift")
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("SHARD_CANDIDATE_DRIFT", res.stderr)

            # 2. Tampered rows.jsonl vs receipt sha256
            dirs2 = {"S1": tdp / "t1", "S2": tdp / "t2", "S3": tdp / "t3"}
            write_shard_dir(dirs2["S1"], "S1", s1, self.fixtures, self.oracle)
            write_shard_dir(dirs2["S2"], "S2", s2, self.fixtures, self.oracle)
            write_shard_dir(dirs2["S3"], "S3", s3, self.fixtures, self.oracle)
            with (dirs2["S1"] / "rows.jsonl").open("a", encoding="utf-8") as f:
                f.write("\n")
            res2 = self._run_join(dirs2, tdp / "out_tamper")
            self.assertNotEqual(res2.returncode, 0)
            self.assertIn("SHARD_RAW_ROWS_HASH_MISMATCH", res2.stderr)

            # 3. Duplicate row id across S1 and S2
            dirs3 = {"S1": tdp / "u1", "S2": tdp / "u2", "S3": tdp / "u3"}
            write_shard_dir(dirs3["S1"], "S1", s1, self.fixtures, self.oracle)
            write_shard_dir(dirs3["S2"], "S2", [s1[0], *s2[1:]], self.fixtures, self.oracle)
            write_shard_dir(dirs3["S3"], "S3", s3, self.fixtures, self.oracle)
            res3 = self._run_join(dirs3, tdp / "out_dup")
            self.assertNotEqual(res3.returncode, 0)
            self.assertIn("SHARD_DUPLICATE_OR_MISMATCHED_SCHEDULE", res3.stderr)


if __name__ == "__main__":
    unittest.main()
