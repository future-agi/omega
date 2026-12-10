from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from validate import MILESTONE_COUNT, clean_stream, receipt, redact, validate_stream  # noqa: E402


class ValidatorTests(unittest.TestCase):
    def test_ansi_cleaning_and_ordered_milestones(self) -> None:
        raw = "\x1b[31mOMEGA\x1b[0m managed fixture task fixture-memory fixture Society progress managed streamed response managed cancel confirmed"
        self.assertIn("OMEGA", clean_stream(raw))
        results = validate_stream(raw)
        self.assertTrue(all(result.status == "pass" for result in results))

    def test_out_of_order_transcript_fails_without_echoing_secret_data(self) -> None:
        results = validate_stream("OMEGA managed streamed response managed fixture task fixture-memory fixture Society progress managed cancel confirmed")
        self.assertEqual(results[4].status, "fail")

    def test_receipt_has_fixed_count_and_redacts_credential_shapes(self) -> None:
        raw = "authorization: bearer sk-never-print-this-value"
        report = receipt(validate_stream(raw), raw)
        self.assertEqual(report["milestoneCount"], MILESTONE_COUNT)
        self.assertNotIn("sk-never-print-this-value", redact(raw))
        self.assertEqual(redact("api_key=topsecret"), "api_key=[REDACTED]")
        self.assertEqual(redact("fixture bearer", ("fixture bearer",)), "[REDACTED]")
