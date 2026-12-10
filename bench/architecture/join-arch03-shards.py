#!/usr/bin/env python3
"""Separate data-only multi-run join adapter for ARCH-03 shards S1/S2/S3.

Leaves analyze.py, analyze-recovery.py, and statistics.py byte-identical.
Validates all three immutable shard outputs, verifies disjoint 800-row union
preserving original global order, invokes the frozen analyze-recovery reducer
once over the unified census, and emits create-only provenance-preserving outputs.
DEV / INTERNAL. Value-free metadata and synthetic systems outcomes only.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent

SHARD_SPECS = {
    "S1": (0, 17, 272, "a8e2c9987e9774c0237ef54e710443a14faaa1ea1d2b0316b5a804eb0b177090"),
    "S2": (17, 34, 272, "515645932f566963777dab4af170b512a53724b73d2af263ddf18cee88943f60"),
    "S3": (34, 50, 256, "d42ba26b30405c351486d0d55a71ae09f2e8b11fcb7ab9028880bd6b43a63624"),
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def fail(code: str, detail: str = "") -> None:
    msg = f"{code}: {detail}" if detail else code
    sys.stderr.write(msg + "\n")
    sys.exit(2)


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def build_expected_full_schedule(fixtures: dict) -> list[dict]:
    cfg = fixtures["restart"]
    boundaries = [*cfg["boundaries"], "no_crash"]
    out = []
    for order, blk in enumerate(cfg["blocks"]):
        for boundary in boundaries:
            for pos, arm in enumerate(blk["order"]):
                out.append({
                    "id": f"{blk['id']}-{boundary}-{arm}",
                    "block": blk["id"],
                    "order": order,
                    "position": pos,
                    "arm": arm,
                    "boundary": boundary,
                })
    return out


def write_create_only(path: Path, payload: dict) -> str:
    data = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    return sha256_bytes(data)


def read_and_validate_shard(shard_id: str, shard_dir: Path, expected_ids: list[str], expected_fixture_sha: str, expected_oracle_sha: str):
    if not shard_dir.is_dir() or shard_dir.is_symlink():
        fail("SHARD_DIR_INVALID", str(shard_dir))

    reg_path = shard_dir / "registration.json"
    rows_path = shard_dir / "rows.jsonl"
    receipt_path = shard_dir / "receipt.json"
    for p in (reg_path, rows_path, receipt_path):
        if not p.is_file() or p.is_symlink():
            fail("SHARD_ARTIFACT_MISSING", str(p))

    reg_bytes = reg_path.read_bytes()
    rows_bytes = rows_path.read_bytes()
    receipt_bytes = receipt_path.read_bytes()

    reg = json.loads(reg_bytes.decode("utf-8"))
    receipt = json.loads(receipt_bytes.decode("utf-8"))

    if reg.get("experiment") != "ARCH-03" or reg.get("mode") != "MEASUREMENT":
        fail("SHARD_EXPERIMENT_OR_MODE_MISMATCH", shard_id)
    if receipt.get("experiment") != "ARCH-03" or receipt.get("mode") != "MEASUREMENT":
        fail("SHARD_RECEIPT_MODE_MISMATCH", shard_id)
    if receipt.get("registration_sha256") != sha256_bytes(reg_bytes):
        fail("SHARD_REGISTRATION_HASH_MISMATCH", shard_id)
    if receipt.get("raw_rows_sha256") != sha256_bytes(rows_bytes):
        fail("SHARD_RAW_ROWS_HASH_MISMATCH", shard_id)
    if reg.get("fixture_sha256") != expected_fixture_sha:
        fail("SHARD_FIXTURE_HASH_DRIFT", shard_id)
    if reg.get("oracle_sha256") != expected_oracle_sha:
        fail("SHARD_ORACLE_HASH_DRIFT", shard_id)

    shard_meta = reg.get("arch03_shard") or {}
    if shard_meta.get("shard_id") != shard_id:
        fail("SHARD_REGISTRATION_ID_MISMATCH", f"{shard_id} vs {shard_meta.get('shard_id')}")

    raw_lines = [line for line in rows_bytes.decode("utf-8").splitlines() if line.strip()]
    parsed_rows = [json.loads(line) for line in raw_lines]
    row_by_id = {}
    for idx, row in enumerate(parsed_rows):
        rid = row.get("id")
        if rid in row_by_id:
            fail("SHARD_DUPLICATE_OR_MISMATCHED_SCHEDULE", f"duplicate row {rid} inside {shard_id}")
        if row.get("candidate_sha") != reg.get("candidate_sha"):
            fail("SHARD_ROW_CANDIDATE_DRIFT", f"{shard_id}:{rid}")
        row_by_id[rid] = (row, sha256_bytes(raw_lines[idx].encode("utf-8")))

    expected_set = set(expected_ids)
    actual_set = set(row_by_id.keys())
    extra = actual_set - expected_set
    if extra:
        fail("SHARD_DUPLICATE_OR_MISMATCHED_SCHEDULE", f"unexpected row ids in {shard_id}: {sorted(extra)[:5]}")

    ordered_rows = []
    row_origin = {}
    missing_ids = []
    for rid in expected_ids:
        if rid in row_by_id:
            row, line_sha = row_by_id[rid]
            ordered_rows.append(row)
            row_origin[rid] = {
                "shard": shard_id,
                "status": row.get("status"),
                "raw_line_sha256": line_sha,
                "source_rows_jsonl": str(rows_path),
            }
        else:
            missing_ids.append(rid)

    shard_prov = {
        "shard_id": shard_id,
        "dir": str(shard_dir),
        "candidate_sha": reg.get("candidate_sha"),
        "store_scope": reg.get("store_scope"),
        "registration_sha256": sha256_bytes(reg_bytes),
        "raw_rows_sha256": sha256_bytes(rows_bytes),
        "receipt_sha256": sha256_bytes(receipt_bytes),
        "expected_rows": len(expected_ids),
        "present_rows": len(ordered_rows),
        "missing_row_ids": missing_ids,
    }
    return ordered_rows, row_origin, shard_prov, reg


def main() -> None:
    parser = argparse.ArgumentParser(description="Join ARCH-03 S1/S2/S3 shards through frozen analyze-recovery.py")
    parser.add_argument("--s1", required=True)
    parser.add_argument("--s2", required=True)
    parser.add_argument("--s3", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out)
    if out_dir.exists() or out_dir.is_symlink():
        fail("JOIN_OUT_EXISTS_OR_SYMLINK", str(out_dir))

    fixtures_path = HERE / "fixtures.json"
    oracle_path = HERE / "oracle.json"
    fixtures = json.loads(fixtures_path.read_text(encoding="utf-8"))
    oracle = json.loads(oracle_path.read_text(encoding="utf-8"))
    fixture_sha = sha256_file(fixtures_path)
    oracle_sha = sha256_file(oracle_path)

    full_schedule = build_expected_full_schedule(fixtures)
    if len(full_schedule) != 800:
        fail("FULL_SCHEDULE_SIZE_UNEXPECTED", str(len(full_schedule)))

    shard_dirs = {"S1": Path(args.s1), "S2": Path(args.s2), "S3": Path(args.s3)}
    unified_rows = []
    unified_origin = {}
    shard_provenance = {}
    common_candidate = None
    common_scope = None

    for shard_id in ("S1", "S2", "S3"):
        lo, hi, expected_count, expected_digest = SHARD_SPECS[shard_id]
        expected_slice = [r["id"] for r in full_schedule if lo <= r["order"] < hi]
        if len(expected_slice) != expected_count:
            fail("SHARD_SPEC_COUNT_MISMATCH", shard_id)
        slice_digest = sha256_bytes(("\n".join(expected_slice) + "\n").encode("utf-8"))
        if slice_digest != expected_digest:
            fail("SHARD_SPEC_DIGEST_MISMATCH", shard_id)

        rows, origin, prov, reg = read_and_validate_shard(
            shard_id, shard_dirs[shard_id], expected_slice, fixture_sha, oracle_sha
        )
        cand = reg.get("candidate_sha")
        scope = reg.get("store_scope")
        if common_candidate is None:
            common_candidate = cand
            common_scope = scope
        else:
            if cand != common_candidate:
                fail("SHARD_CANDIDATE_DRIFT", f"{shard_id}: {cand} != {common_candidate}")
            if scope != common_scope:
                fail("SHARD_STORE_SCOPE_DRIFT", shard_id)

        for rid in origin:
            if rid in unified_origin:
                fail("SHARD_DUPLICATE_OR_MISMATCHED_SCHEDULE", f"duplicate across shards: {rid}")
        unified_origin.update(origin)
        unified_rows.extend(rows)
        shard_provenance[shard_id] = prov

    # Load frozen statistics.py and analyze-recovery.py without modifying them.
    load_module("statistics_helpers", HERE / "statistics.py")
    frozen_recovery = load_module("analyze_recovery_frozen", HERE / "analyze-recovery.py")
    results = frozen_recovery.analyze(None, unified_rows, fixtures, oracle)

    out_dir.mkdir(parents=True, exist_ok=False)
    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    summary_payload = {
        "schema": "architecture-arch03-shard-join-summary/v1",
        "experiment": "ARCH-03",
        "mode": "MEASUREMENT",
        "label": "DEV/INTERNAL; three sequential execution episodes joined through frozen analyze-recovery.py",
        "candidate_sha": common_candidate,
        "store_scope": common_scope,
        "total_scheduled": len(full_schedule),
        "total_present": len(unified_rows),
        "missing_row_ids": [rid for s in ("S1", "S2", "S3") for rid in shard_provenance[s]["missing_row_ids"]],
        "results": results,
    }
    prov_payload = {
        "schema": "architecture-arch03-shard-join-provenance/v1",
        "derived_from_shards": True,
        "total_rows": len(unified_origin),
        "shards": shard_provenance,
        "row_origin": unified_origin,
        "frozen_modules": {
            "statistics.py": sha256_file(HERE / "statistics.py"),
            "analyze-recovery.py": sha256_file(HERE / "analyze-recovery.py"),
            "analyze.py": sha256_file(HERE / "analyze.py"),
            "fixtures.json": fixture_sha,
            "oracle.json": oracle_sha,
        },
    }
    summary_sha = write_create_only(out_dir / "joined-summary.json", summary_payload)
    prov_sha = write_create_only(out_dir / "joined-provenance.json", prov_payload)
    receipt_payload = {
        "schema": "architecture-arch03-shard-join-receipt/v1",
        "recorded_at_utc": now_utc,
        "derived_from_shards": True,
        "not_a_native_single_run_receipt": True,
        "candidate_sha": common_candidate,
        "joined_summary_sha256": summary_sha,
        "joined_provenance_sha256": prov_sha,
        "join_adapter_sha256": sha256_file(Path(__file__).resolve()),
        "shards": {k: shard_provenance[k]["receipt_sha256"] for k in ("S1", "S2", "S3")},
    }
    write_create_only(out_dir / "joined-receipt.json", receipt_payload)
    print(json.dumps({
        "status": "JOINED_OK",
        "total_present": len(unified_rows),
        "total_scheduled": len(full_schedule),
        "joined_summary_sha256": summary_sha[:12],
    }))


if __name__ == "__main__":
    main()
