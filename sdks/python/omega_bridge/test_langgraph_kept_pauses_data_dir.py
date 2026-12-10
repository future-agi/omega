"""A stateless run looks for kept pauses only under a data dir shaped like the bridge's own layout.

The bridge gives each run `<root>/adapters/<entry>/{runs,threads}/<id>`. A stateless run looks for kept pauses under
that `<root>`. A data dir of any other shape, such as one directly under /tmp, has no kept pauses, and its run completes.
Real SDK and SQLite, in process; run with the langgraph-python fixture venv.
"""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from omega_bridge.adapters import langgraph as adapter  # noqa: E402


def graph():
    from typing import TypedDict
    from langgraph.graph import END, START, StateGraph

    class State(TypedDict):
        value: str

    builder = StateGraph(State)
    builder.add_node("step", lambda state: {"value": state["value"] + "-done"})
    builder.add_edge(START, "step")
    builder.add_edge("step", END)
    return builder.compile()


def stateless(directory):
    return dict(runId="shallow-run", entryId="unit.agent", threadId=None, previous=None, history=[], resume=None,
                traceparent="", contentLane=True, dataDir=str(Path(directory).resolve()))


async def frames(state):
    generator = adapter.run(graph(), {"value": "input"}, state)
    collected = []
    try:
        async for frame in generator:
            collected.append(frame)
    finally:
        await generator.aclose()
    return collected


def kept_record(directory, run_id):
    directory.mkdir(parents=True)
    (directory / "kept-pause.json").write_text(json.dumps({"runId": run_id, "entryId": "unit.agent",
                                                            "createdAt": time.time()}))


class KeptPausesDataDir(unittest.TestCase):
    def test_kept_pauses_shallow_data_dir(self):
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="kept-pauses-shallow-") as directory:
            self.assertLess(len(Path(directory).resolve().parents), 4)
            result = asyncio.run(frames(stateless(directory)))
        final = [frame for frame in result if frame.get("kind") == "final"]
        self.assertEqual(len(final), 1, result)
        self.assertEqual(final[0]["output"], {"value": "input-done"})

    def test_kept_pauses_found_under_the_bridge_layout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            kept_record(root / "adapters" / "entry" / "threads" / "kept-run", "kept-run")
            own = root / "adapters" / "entry" / "runs" / "own-run"
            own.mkdir(parents=True)
            found = adapter._kept_pauses({"dataDir": str(own)})
        self.assertEqual([record["runId"] for _, _, record in found], ["kept-run"])

    def test_kept_pauses_other_shape_finds_none(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            kept_record(root / "adapters" / "entry" / "threads" / "kept-run", "kept-run")
            other = root / "adapters" / "entry" / "elsewhere" / "own-run"
            other.mkdir(parents=True)
            self.assertEqual(adapter._kept_pauses({"dataDir": str(other)}), [])


if __name__ == "__main__":
    unittest.main()
