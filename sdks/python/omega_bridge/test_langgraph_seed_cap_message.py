"""A thread seed over the bridge's seed caps is refused with a message that names those caps.

Calls the adapter's seed_thread directly: the bounds are checked before any SDK, store or child is touched, so this
needs neither LangGraph nor a loopback child. The caps themselves are pinned by test_langgraph_bounds.py.
"""
from __future__ import annotations

import asyncio
import unittest
from unittest import mock

from omega_bridge.adapters import langgraph as adapter

ONE = {"values": {"total": 1}, "as_node": "first"}


class Graph:
    """A stand-in compiled graph: not a factory entry, and not read before the bounds check."""


def refusal(supersteps):
    """The ValueError text seed_thread raises for `supersteps`, or None when it raises no ValueError."""
    try:
        asyncio.run(adapter.seed_thread(Graph(), {}, supersteps=supersteps))
    except ValueError as error:
        return str(error)
    return None


class SeedCapMessage(unittest.TestCase):
    def test_the_caps_are_256_supersteps_of_128_updates(self):
        self.assertEqual((adapter.SEED_SUPERSTEPS_MAX, adapter.SEED_UPDATES_MAX), (256, 128))

    def test_a_seed_over_the_superstep_cap_names_both_caps(self):
        self.assertEqual(refusal([{"updates": [ONE]}] * 257), "Expected 1-256 supersteps of 1-128 updates")

    def test_a_superstep_over_the_update_cap_names_both_caps(self):
        self.assertEqual(refusal([{"updates": [ONE] * 129}]), "Expected 1-256 supersteps of 1-128 updates")

    def test_an_empty_seed_or_superstep_names_both_caps(self):
        for supersteps in ([], [{"updates": []}], "not-a-list", [{"updates": [ONE], "extra": 1}]):
            with self.subTest(supersteps=supersteps):
                self.assertEqual(refusal(supersteps), "Expected 1-256 supersteps of 1-128 updates")

    def test_the_message_is_read_from_the_cap_constants(self):
        with mock.patch.object(adapter, "SEED_SUPERSTEPS_MAX", 4), \
                mock.patch.object(adapter, "SEED_UPDATES_MAX", 2):
            self.assertEqual(refusal([{"updates": [ONE]}] * 5), "Expected 1-4 supersteps of 1-2 updates")
            self.assertEqual(refusal([{"updates": [ONE] * 3}]), "Expected 1-4 supersteps of 1-2 updates")


if __name__ == "__main__":
    unittest.main()
