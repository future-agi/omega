"""`import orjson` in a bridge process: the project's own package, meteorjson, or the stand-in of omega_bridge._orjson_compat.

Each case runs in a process of its own, with packages of this environment hidden as if they were not installed.
"""
from __future__ import annotations

import importlib.util
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = str(Path(__file__).resolve().parent.parent)
SETUP = """
import sys
from importlib.machinery import PathFinder
HIDDEN = set(sys.argv[3].split(","))
class Paths:
    @staticmethod
    def find_spec(name, path=None, target=None):
        if name in HIDDEN:  # Only the folder "own" of a test can hold it.
            path = [folder for folder in sys.path if folder == sys.argv[2]]
        return PathFinder.find_spec(name, path, target)
sys.meta_path[sys.meta_path.index(PathFinder)] = Paths
sys.path.insert(0, sys.argv[1])
from omega_bridge._orjson_compat import ensure_orjson
"""


def bridge(script, hidden="orjson,meteorjson", files=None):
    """What `script` prints with these packages hidden; `files` are put into a folder "own", whose path is sys.argv[2]."""
    with tempfile.TemporaryDirectory() as folder:
        own = Path(folder, "own")
        own.mkdir()
        for name, text in (files or {}).items():
            (own / name).write_text(text, encoding="utf-8")
        done = subprocess.run([sys.executable, "-I", "-c", SETUP + textwrap.dedent(script), ROOT, str(own), hidden],
                              capture_output=True, text=True, timeout=60, encoding="utf-8")
    if done.returncode != 0:
        raise AssertionError(done.stderr)
    return done.stdout.strip()


class TestOrjsonCompat(unittest.TestCase):
    def test_the_projects_own_package_is_never_hidden(self):
        # The folder comes onto the path after the bridge has started, as a project's own folder does.
        self.assertEqual(bridge("""
            ensure_orjson(); ensure_orjson()
            sys.path.insert(0, sys.argv[2])
            import orjson
            print(orjson.WHOSE, ensure_orjson())
        """, files={"orjson.py": "WHOSE = 'the project'"}), "the project True")

    def test_a_broken_package_says_so_itself(self):
        self.assertEqual(bridge("""
            ensure_orjson()
            sys.path.insert(0, sys.argv[2])
            try:
                import orjson
            except ImportError as error:
                print(error)
        """, files={"orjson.py": "raise ImportError('built for another Python')"}), "built for another Python")

    def test_meteorjson_answers_for_orjson(self):
        text = "__all__ = ('dumps', 'Fragment')\n__version__ = '3.13.0'\ndumps = 'its own dumps'\nclass Fragment: pass\n"
        self.assertEqual(bridge("""
            sys.path.insert(0, sys.argv[2])
            print(ensure_orjson())
            import orjson, meteorjson
            print(orjson.dumps, orjson.Fragment is meteorjson.Fragment, orjson.__version__, orjson.__name__, meteorjson.__spec__.name)
        """, files={"meteorjson.py": text}), "False\nits own dumps True 3.13.0 orjson meteorjson")

    def test_the_stand_in_takes_and_refuses_what_orjson_does(self):
        # Every line was written by orjson 3.13.0 with the same calls.
        self.assertEqual(bridge(r"""
            print(ensure_orjson())
            import dataclasses, datetime, enum, importlib.util, math, uuid
            import orjson
            assert importlib.util.find_spec("orjson") is not None
            class Color(enum.Enum): RED = "red"
            @dataclasses.dataclass
            class Item: name: str; _hidden: int = 0
            def show(call):
                try: print(ascii(call()))
                except Exception as error: print(isinstance(error, orjson.JSONEncodeError), isinstance(error, orjson.JSONDecodeError))
            when = datetime.datetime(2026, 12, 25, 1, 2, 3, 4, tzinfo=datetime.timezone.utc)
            show(lambda: orjson.dumps({"a": orjson.Fragment(b'{"x": 1}'), "b": [orjson.Fragment("2"), "\u00e9"]}))
            show(lambda: orjson.dumps([when, when.date(), uuid.UUID(int=1), Color.RED, Item("n"), (1, math.nan)]))
            show(lambda: orjson.dumps({"b": when, "a": 1}, option=orjson.OPT_SORT_KEYS | orjson.OPT_UTC_Z | orjson.OPT_OMIT_MICROSECONDS | orjson.OPT_APPEND_NEWLINE))
            show(lambda: orjson.dumps({1: 2, None: 3}, option=orjson.OPT_NON_STR_KEYS))
            show(lambda: orjson.dumps({1: 2}))
            show(lambda: orjson.dumps(2 ** 64))
            show(lambda: orjson.dumps("\ud83d"))
            show(lambda: orjson.dumps({1, 2}))
            show(lambda: orjson.dumps({1}, default=list))
            show(lambda: orjson.loads(b'{"a": [1, 18446744073709551616]}'))
            show(lambda: orjson.loads("NaN"))
            show(lambda: orjson.loads("1" + "0" * 400))
            show(lambda: orjson.loads("1" * 5000))
            show(lambda: orjson.loads('"\\ud83d"'))
        """), "\n".join([
            "False",
            r"""b'{"a":{"x": 1},"b":[2,"\xc3\xa9"]}'""",
            """b'["2026-12-25T01:02:03.000004+00:00","2026-12-25","00000000-0000-0000-0000-000000000001","red",{"name":"n"},[1,null]]'""",
            r"""b'{"a":1,"b":"2026-12-25T01:02:03Z"}\n'""", """b'{"1":2,"null":3}'""",
            "True False", "True False", "True False", "True False", "b'[1]'", "{'a': [1, 1.8446744073709552e+19]}", *["False True"] * 4]))

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "needs numpy")
    def test_the_stand_in_asks_default_for_an_array_it_cannot_take(self):
        self.assertEqual(bridge("""
            ensure_orjson()
            import numpy, orjson
            print(orjson.dumps([numpy.array([[1, 2]]), numpy.float64("nan")], option=orjson.OPT_SERIALIZE_NUMPY))
            print(orjson.dumps(numpy.array(["a", "b"]), default=lambda value: value.tolist(), option=orjson.OPT_SERIALIZE_NUMPY))
            try:
                orjson.dumps(numpy.array(["a"]), option=orjson.OPT_SERIALIZE_NUMPY)
            except TypeError as error:
                print("install the orjson package" in str(error))
        """), "b'[[[1,2]],null]'\nb'[\"a\",\"b\"]'\nTrue")

    def test_the_stand_in_names_what_it_lacks(self):
        self.assertEqual(bridge("""
            ensure_orjson()
            import orjson
            try:
                orjson.something_new
            except AttributeError as error:
                print(error)
        """), "Omega's stand-in for orjson has no 'something_new': install the orjson package in the project's Python environment")

    @unittest.skipUnless(importlib.util.find_spec("langgraph") and importlib.util.find_spec("langgraph.store.sqlite"),
                         "needs langgraph-checkpoint-sqlite")
    def test_the_langgraph_store_keeps_items_without_orjson(self):
        # langgraph-checkpoint-sqlite 3.2 imports meteorjson by its own name, and pip installs it with it.
        source = Path(importlib.util.find_spec("langgraph.store.sqlite").origin).parent.joinpath("base.py").read_text(encoding="utf-8")
        self.assertEqual(bridge("""
            import asyncio
            ensure_orjson()
            from langgraph.store.sqlite.aio import AsyncSqliteStore
            async def main():
                for _ in range(2):  # The first use makes the file, the second one reads what it holds.
                    async with AsyncSqliteStore.from_conn_string(sys.argv[2] + "/store.sqlite3") as store:
                        await store.setup()
                        await store.aput(("papers",), "p1", {"title": "Caf\u00e9", "read": True, "pages": 12})
                        item = await store.aget(("papers",), "p1")
                        found = await store.asearch(("papers",), filter={"read": True, "pages": {"$gt": 3}})
                        print(ascii(item.value), len(found))
            asyncio.run(main())
        """, hidden="orjson" if "import meteorjson" in source else "orjson,meteorjson"),
            "\n".join(["{'title': 'Caf\\xe9', 'read': True, 'pages': 12} 1"] * 2))


if __name__ == "__main__":
    unittest.main()
