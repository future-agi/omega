#!/usr/bin/env python3
"""Validate a captured TUI PTY stream and write a redacted JSON receipt."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Iterable

MILESTONE_COUNT = 24

# These transcript milestones prove that managed-controller feedback reached the real TUI. Stream
# cursor/no-duplicate assertions come from the fixture's SDK request record, not terminal redraws.
TRANSCRIPT_MILESTONES: tuple[tuple[str, str], ...] = (
    ("layout.fullscreen", "OMEGA"),
    ("typed.input", "managed fixture task"),
    ("memory.feedback", "fixture-memory"),
    ("society.feedback", "fixture Society progress"),
    ("streamed.progress", "managed streamed response"),
    ("interrupt.cancel", "managed cancel confirmed"),
)

ANSI_CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
ANSI_OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
BOX_CHARS = str.maketrans("", "", "│╭╰╮╯─")
SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"(?i)(authorization\s*:\s*bearer\s+)[^\s,;]+"),
    re.compile(r"(?i)(api[_ -]?key\s*[=:]\s*)[^\s,;]+"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
)


@dataclass(frozen=True)
class Result:
    id: str
    status: str
    detail: str = ""


def clean_stream(raw: str) -> str:
    """Remove terminal control sequences while preserving searchable rendered text."""
    return ANSI_CSI.sub("", ANSI_OSC.sub("", raw)).replace("\r", "").replace("\n", "").translate(BOX_CHARS)


def redact(value: str, secrets: Iterable[str] = ()) -> str:
    redacted = value
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, "[REDACTED]")
    for pattern in SECRET_PATTERNS:
        redacted = pattern.sub(lambda match: f"{match.group(1)}[REDACTED]" if match.lastindex else "[REDACTED]", redacted)
    return redacted


def validate_stream(raw: str, milestones: Iterable[tuple[str, str]] = TRANSCRIPT_MILESTONES) -> list[Result]:
    clean = clean_stream(raw)
    cursor = 0
    results: list[Result] = []
    for milestone_id, needle in milestones:
        index = clean.find(needle, cursor)
        if index < 0:
            results.append(Result(milestone_id, "fail", "missing-or-out-of-order"))
            continue
        results.append(Result(milestone_id, "pass"))
        cursor = index + len(needle)
    return results


def receipt(results: Iterable[Result], raw: str) -> dict[str, object]:
    entries = [asdict(result) for result in results]
    return {
        "schema": "omega.tui-e2e.receipt.v1",
        "milestoneCount": MILESTONE_COUNT,
        "validatedCount": len(entries),
        "passed": sum(entry["status"] == "pass" for entry in entries),
        "failed": sum(entry["status"] == "fail" for entry in entries),
        "streamSha256": hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest(),
        "results": entries,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stream", type=Path)
    parser.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args(argv)

    raw = args.stream.read_bytes().decode("utf-8", "replace")
    results = validate_stream(raw)
    report = receipt(results, raw)
    args.receipt.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    for result in results:
        print(f"{result.status.upper():4} {result.id}" + (f" ({redact(result.detail)})" if result.detail else ""))
    print(json.dumps({key: report[key] for key in ("milestoneCount", "passed", "failed")}, sort_keys=True))
    return 1 if report["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
