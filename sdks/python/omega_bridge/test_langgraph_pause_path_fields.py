"""`_pause_path_fields`: the `ns` and `nodes` a marked breakpoint frame adds, and the bounds that omit them.

The bounds are in UTF-16 code units, the unit the TypeScript receiver counts in, so a name the receiver would drop is
not sent. Pure function tests: no SDK graph, no model, no network.
Run with: python -I -B sdks/python/omega_bridge/test_langgraph_pause_path_fields.py
"""
from __future__ import annotations
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge.adapters.langgraph import _pause_path_fields  # noqa: E402

ASTRAL = "\U0001F50E"


class Pause(dict):
    """A pause as the adapter builds it: {"node"} plus the `nodes` attribute."""

    def __init__(self, nodes):
        super().__init__(node=nodes[0])
        self.nodes = list(nodes)


def fields(nodes, namespace=""):
    return _pause_path_fields(Pause(nodes), [namespace])


class PausePathFields(unittest.TestCase):
    def test_a_name_of_61_astral_characters_is_122_units_and_is_omitted(self):
        self.assertEqual(fields([ASTRAL * 61]), {})

    def test_60_astral_characters_are_exactly_120_units_and_kept(self):
        name = ASTRAL * 60
        self.assertEqual(fields([name]), {"ns": [], "nodes": [name]})

    def test_120_units_are_kept_and_121_are_omitted(self):
        self.assertEqual(fields(["a" * 120]), {"ns": [], "nodes": ["a" * 120]})
        self.assertEqual(fields(["a" * 121]), {})

    def test_a_namespace_over_2048_units_is_omitted_by_units_not_characters(self):
        within = "|".join(["n" * 100 + ":" + str(i) for i in range(19)])
        self.assertLessEqual(len(within), 2048)
        self.assertEqual(fields(["check"], within)["ns"][0], "n" * 100 + ":0")
        astral_segments = "|".join([ASTRAL * 30 + ":1" for _ in range(40)])
        self.assertLessEqual(len(astral_segments), 2048)
        self.assertGreater(sum(2 if ord(char) > 0xFFFF else 1 for char in astral_segments), 2048)
        self.assertEqual(fields(["check"], astral_segments), {})
        self.assertEqual(fields(["check"], "n" * 2049), {})

    def test_a_lone_surrogate_is_one_unit_and_does_not_raise(self):
        name = "\ud800" * 120
        self.assertEqual(fields([name]), {"ns": [], "nodes": [name]})
        self.assertEqual(fields(["\ud800" * 121]), {})

    def test_a_control_character_in_a_segment_omits_both(self):
        self.assertEqual(fields(["check"], "review:1\u0001"), {})

    def test_an_empty_segment_omits_both(self):
        self.assertEqual(fields(["check"], "review:1||inner:2"), {})

    def test_a_segment_with_two_colons_omits_both(self):
        self.assertEqual(fields(["check"], "a:b:c"), {})

    def test_a_well_formed_path_is_sent(self):
        self.assertEqual(fields(["check", "z"], "review:1|inner"), {"ns": ["review:1", "inner"], "nodes": ["check", "z"]})


if __name__ == "__main__":
    unittest.main()
