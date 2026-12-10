from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from fixture_daemon import DUMMY_BEARER, FixtureDaemon, FixtureReceipt, managed_events  # noqa: E402


class FixtureDaemonContractTests(unittest.TestCase):
    def test_workspace_accepts_the_explicit_fixture_bearer(self) -> None:
        with FixtureDaemon() as daemon:
            request = Request(
                f"{daemon.url}/workspace/conversations",
                headers={"authorization": f"Bearer {DUMMY_BEARER}"},
            )
            with urlopen(request, timeout=2) as response:  # noqa: S310 - loopback fixture URL
                self.assertEqual(response.status, 200)
                body = json.load(response)
            receipt = daemon.receipt()

        self.assertEqual(body["schemaVersion"], "omega-workspace/v1")
        self.assertEqual(receipt.lists, 1)
        self.assertTrue(receipt.authenticated)

    def test_stream_has_one_deliberate_resume_boundary_and_ordered_durable_ids(self) -> None:
        frames = managed_events()
        durable_ids = [event["seq"] for durable, event in frames if durable]
        self.assertEqual(durable_ids, [1, 2, 3, 4, 5, 6])
        self.assertEqual([event["type"] for durable, event in frames if not durable], ["message_delta"])

    def test_receipt_requires_sdk_wire_resume_control_and_references(self) -> None:
        receipt = FixtureReceipt(
            healthz=1,
            creates=1,
            lists=1,
            details=3,
            event_cursors=(0, 3),
            durable_ids=(1, 2, 3, 4, 5, 6),
            cancels=1,
            control_statuses=1,
            trees=1,
            evidence=1,
            browser=1,
            authenticated=True,
        )
        self.assertTrue(all(receipt.milestones().values()))
