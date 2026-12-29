"""What is said about a file or a graph of the project that does not load: the kind of the error, the file, the line and one step, with the name
of a missing package or variable. What is never said: any text of the error, because it can hold what the project read. Each case is a real
project under the real bridge process."""
import http.client
import importlib
import inspect
import json
import os
import re
import secrets
import shlex
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

BOOTSTRAP = Path(__file__).resolve().parent / "bootstrap.py"


class Bridge:
    """The bridge process of one project, as Studio starts it."""

    def __init__(self, root, environment):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.token = secrets.token_hex(32)
        data = root / ".omega" / "bridge"
        data.mkdir(parents=True, exist_ok=True)
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", str(BOOTSTRAP)], cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env={"PATH": "/usr/bin:/bin", "HOME": str(root), "LANG": "C.UTF-8", "OMEGA_BRIDGE_PORT": str(self.port),
                 "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token, "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1",
                 "OMEGA_BRIDGE_DATA": str(data), **environment})

    def describe(self):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
                connection.request("GET", "/omega-bridge/v1/describe", None, {"Authorization": "Bearer " + self.token})
                return json.loads(connection.getresponse().read())["entries"]
            except (OSError, http.client.HTTPException):
                time.sleep(0.05)
        raise AssertionError("the bridge did not answer")

    def end(self):
        self.process.terminate()
        return self.process.communicate(timeout=10)[0].decode()


def needs(module):
    """Skips the test where the environment does not hold `module`."""
    try:
        importlib.import_module(module)
    except ImportError as error:
        raise unittest.SkipTest(f"needs {module}") from error


def each(*cases):
    """Runs a test once with every one of `cases` behind its folder and its project."""
    def mark(test):
        test.cases = cases
        return test

    return mark


def described_in(tmp_path):
    """Writes a project whose file `agent.py` names a framework, and returns its entries by id and all that the process printed."""
    def run(source, files=None, **environment):
        for name, text in {"agent.py": "import typing\nif typing.TYPE_CHECKING:\n    import langgraph\n" + textwrap.dedent(source), **(files or {})}.items():
            (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
            (tmp_path / name).write_text(text)
        bridge = Bridge(tmp_path, environment)
        try:
            entries = {entry["id"]: entry for entry in bridge.describe()}
        finally:
            printed = bridge.end()
        return entries, printed

    return run


def said(entries, name="agent"):
    error = entries[name]["loadError"]
    assert entries[name]["requiredEnv"] == []  # The host would refuse every agent for a name that it has no value for.
    return error["message"], error["hint"], re.findall(r" needs ([A-Z_]+)\.$", error["hint"] or "")


def stopped(line, file, module):
    return f'Line {line} of {file} stopped it. To see the whole error, run `{sys.executable} -c "import {module}"`. Repair the cause and save the file.'


# What the project read is `hunter2`, wherever it stands in the error.
READ = {
    "its own text": "raise RuntimeError('refused hunter2')",
    "a second line": "raise RuntimeError('refused\\n  hunter2')",
    "a class of its own": "class Refused(Exception): pass\nraise Refused('hunter2')",
    "a class made from a text": "raise type('Refused hunter2', (Exception,), {})()",
    "settings in the text": "raise ValueError(f\"settings: { {'password': 'hunter2'} }\")",
    "an address": "raise RuntimeError('no answer from postgres://me:hunter2@host.example/db')",
    "a number": "int(open('read.txt').read())",
    "a key of a dict": "{}[open('read.txt').read()]",
    "a date": "import datetime\ndatetime.datetime.fromisoformat(open('read.txt').read())",
    "an ini file": "import configparser\nc = configparser.ConfigParser()\nc.read('read.ini')\nc.get('db', 'password')",
    "a command": "import subprocess\nsubprocess.run(['false', open('read.txt').read()], check=True)",
    "a program": "exec(open('.env').read())",
    "a syntax error of its own": "raise SyntaxError('hunter2', (__file__, 3, 1, 'x'))",
    "a check": "assert 'x' in {}, {'password': 'hunter2'}",
    "a cause": "try:\n    raise ValueError('hunter2')\nexcept ValueError as error:\n    raise RuntimeError('no') from error",
    "a note": "error = RuntimeError('no')\nerror.add_note('hunter2')\nraise error",
    "a file that is not there": "open('/hunter2/none')",
    "a line of the source": "def client(key):\n    raise RuntimeError('no')\nclient('hunter2')",
}


@each(*((kind,) for kind in READ))
def test_nothing_that_the_project_read_is_said(described, kind):
    files = {"read.txt": "8080\nadmin hunter2\n", "read.ini": "[db]\npassword = pa%w0rd-hunter2\n", ".env": "PASSWORD=hunter2\n"}
    entries, printed = described(READ[kind] + "\n", files)
    message, hint, asked = said(entries)
    assert re.fullmatch(r"[A-Z]\w+ \(agent\.py:\d+\)", message)
    assert re.fullmatch(r"Line \d+ of agent\.py stopped it\. To see the whole error, run `.* -c \"import agent\"`\. Repair the cause and save the file\.", hint)
    assert asked == [] and "hunter2" not in json.dumps(entries) + printed and "Traceback" not in printed


def test_a_validation_error_lists_no_value(described):
    needs("pydantic")
    entries, printed = described("""
        from pydantic import BaseModel
        class Settings(BaseModel):
            port: int
            limit: int
        Settings.model_validate({'port': 'made-up-password', 'limit': 'hunter2'})
    """)
    assert said(entries) == ("ValidationError (agent.py:9)", stopped(9, "agent.py", "agent"), [])
    assert "made-up-password" not in json.dumps(entries) + printed and "hunter2" not in json.dumps(entries) + printed


def test_a_settings_field_without_a_value_names_its_variable(described):
    needs("pydantic")
    entries, _ = described("""
        from pydantic import BaseModel
        class Settings(BaseModel):
            openai_api_key: str
        Settings.model_validate({'other': 'made-up-password'})
    """)
    assert said(entries) == ("ValidationError (agent.py:8)", "agent.py line 8 needs OPENAI_API_KEY.", ["OPENAI_API_KEY"])


def test_a_text_that_is_not_json_is_named_with_its_place(described):
    entries, printed = described("import json\njson.load(open('config.json'))\n", {"config.json": '{"key": made-up-password}'})
    assert said(entries)[:2] == ("JSONDecodeError: the text is not valid JSON, line 1 column 9 (agent.py:5)", stopped(5, "agent.py", "agent"))
    assert "made-up-password" not in json.dumps(entries) + printed


@each(
    ("def agent(:", "agent.py:4:11 has a syntax error: invalid syntax"),
    ("client(hunter2=1, hunter2=2)", "agent.py:4:19 has a syntax error: keyword argument repeated"),
    ("key = 'hunter2", "agent.py:4:7 has a syntax error: unterminated string literal (detected at line 4)"),
    ("key = hunter2 'value'", "agent.py:4:15 has a syntax error: invalid syntax"),
)
def test_a_syntax_error_names_no_word_of_the_source(described, line, message):
    entries, printed = described(line + "\n")
    assert said(entries) == (message, "Correct line 4 of agent.py and save the file.", [])
    assert "hunter2" not in json.dumps(entries) + printed


def test_a_syntax_error_of_the_first_line_names_no_word_of_the_source(described):
    entries, _ = described("", {"agent.py": "from __future__ import hunter2\nimport langgraph\n"})
    assert re.fullmatch(r"agent\.py:1(?::\d+)? has a syntax error: this future feature is not defined", said(entries)[0])


@each(("from helper import tool",), ("import importlib\nimportlib.import_module('helper')",),
      ("try:\n    import helper\nexcept SyntaxError as error:\n    raise error",))
def test_a_syntax_error_in_a_file_that_the_agent_imports_keeps_its_place(described, source):
    entries, _ = described(source + "\n", {"helper.py": "key = 1\ndef tool(:\n"})
    assert said(entries) == ("helper.py:2:10 has a syntax error: invalid syntax", "Correct line 2 of helper.py and save the file.", [])


def test_a_key_in_a_path_is_masked(described):
    folder = "".join(("gh", "p_", "abcdefghij1234567890"))  # Made-up, in parts: a scan of the repository looks for whole ones.
    entries, printed = described("import pathlib\n", {f"{folder}/agent.py": "import langgraph\nraise RuntimeError('no')\n"})
    shown = json.dumps([entry["loadError"] for entry in entries.values() if "loadError" in entry])
    assert "[REDACTED]/agent.py:" in shown and folder not in shown


def test_the_command_names_the_file_that_omega_loads(described):
    entries, _ = described("import library\n", {"library.py": "raise RuntimeError('no')\n"})
    assert said(entries) == ("RuntimeError (library.py:1)", stopped(1, "library.py", "agent"), [])


def shows_the_error(root, hint, text):
    """Runs the command of the hint in the project folder, as a person does, and looks for the error's own text."""
    command = re.search(r"run `(.*)`\. Repair", hint)[1]
    return text in subprocess.run(shlex.split(command), cwd=root, capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"}).stderr


def test_the_command_shows_the_error_that_omega_met(described, tmp_path):
    needs("langgraph.checkpoint.sqlite")
    (tmp_path / "langgraph.json").write_text(json.dumps({"dependencies": [".", "./shared"], "graphs": {
        "module": "tutor.graph:agent", "file": "./flat.py:agent", "factory": "./made.py:make"}}))
    entries, _ = described("", {
        "src/tutor/__init__.py": "", "src/tutor/graph.py": "import langgraph\nfrom tutor.settings import url\nagent = None\n",
        "src/tutor/settings.py": "raise RuntimeError('from the settings')\n",
        "flat.py": "import langgraph\nimport common\nagent = None\n", "shared/common.py": "raise RuntimeError('from the shared folder')\n",
        "made.py": "import langgraph\ndef make():\n    raise RuntimeError('from the factory')\n"})
    message, hint, _ = said(entries, "module")
    assert message == "RuntimeError (src/tutor/settings.py:1)" and shows_the_error(tmp_path, hint, "from the settings")
    message, hint, _ = said(entries, "file")
    assert message == "RuntimeError (shared/common.py:1)" and shows_the_error(tmp_path, hint, "from the shared folder")
    # An import does not call the function: no command is better than one that shows nothing.
    assert said(entries, "factory")[:2] == ("RuntimeError (made.py:3)", "Line 3 of made.py stopped it. Repair the cause and save the file.")


LIBRARY = """class CredentialError(Exception): pass
def client():
    raise CredentialError("Missing credentials. Please pass an `api_key`, or set the `OPENAI_API_KEY` or `OPENAI_ADMIN_KEY` variable.")
"""


def test_a_key_that_a_library_asks_for_belongs_to_that_file(described):
    files = {"library.py": LIBRARY, "other.py": "import langgraph_none\nimport langgraph\n"}
    entries, _ = described("import library\nmodel = library.client()\n", files)
    assert said(entries) == ("CredentialError (library.py:3)", "library.py line 3 needs OPENAI_API_KEY.", ["OPENAI_API_KEY"])
    assert said(entries, "other")[2] == []
    # A key that is there was not taken: the reason stands, and nothing is asked for again.
    entries, _ = described("import library\nmodel = library.client()\n", files, OPENAI_API_KEY="made-up-value", OPENAI_ADMIN_KEY="made-up-value")
    assert said(entries)[1:] == (stopped(3, "library.py", "agent"), [])


@each(
    ("import os\nos.environ['SEARCH_TOKEN']\n", ["SEARCH_TOKEN"]),
    ("settings = {}\nsettings['MODEL_API_KEY']\n", []),
    ("import os\nos.environ['OMEGA_SERVE_TOKEN']\n", []),
    ("raise ValueError('the graph has no nodes')\n", []),
    ("import not_installed_here\n", []),
)
def test_a_name_is_asked_for_only_when_the_environment_lacks_it(described, source, asked):
    entries, _ = described(source)
    _, hint, names = said(entries)
    assert names == asked
    assert (" needs " in hint) == bool(asked) or "Studio runs" in hint


def test_a_missing_package_names_the_python_and_the_command(described):
    message, hint, asked = said(described("import not_installed_here.part\n", {"requirements.txt": "langgraph\nnot-installed.here\n"})[0])
    assert message == "ModuleNotFoundError: No module named 'not_installed_here' (agent.py:4)" and asked == []
    assert hint.startswith(f"Studio runs {sys.executable} (") and "Run `" in hint and "install -r requirements.txt" in hint


def test_a_missing_package_that_the_projects_list_does_not_name(described):
    if sys.prefix == sys.base_prefix:
        raise unittest.SkipTest("needs a virtual environment")
    hint = said(described("import not_installed_here\n", {"requirements.txt": "langgraph\n"})[0])[1]
    assert "Check that requirements.txt names the package that has not_installed_here, run `" in hint


def test_a_missing_file_of_the_project_is_no_package(described):
    files = {"tools/__init__.py": "", "tools/other.py": "", "single.py": "", "bare/other.py": ""}
    for source, file in (("from tools.search import find", "tools/search.py"), ("import single.part", "single/part.py"), ("import bare.search", "bare/search.py")):
        assert said(described(source + "\n", files)[0]) == (f"{file} is not in this project (agent.py:4)", "Correct line 4 of agent.py and save the file.", [])


def test_a_graph_has_the_name_it_was_compiled_with_else_its_name_in_langgraph_json(described):
    needs("langgraph.checkpoint.sqlite")
    graph = """from langgraph.graph import END, START, MessagesState, StateGraph
builder = StateGraph(MessagesState).add_node("one", lambda state: {}).add_edge(START, "one").add_edge("one", END)
plain, other, named = builder.compile(), builder.compile(), builder.compile(name="Refund desk")
"""
    names = {"claims": "plain", "travel": "other", "refunds": "named"}
    entries, _ = described("", {"graph.py": graph, "langgraph.json": json.dumps(
        {"dependencies": ["."], "graphs": {name: f"./graph.py:{export}" for name, export in names.items()}})})
    assert {name: entry["label"] for name, entry in entries.items()} == {"claims": "claims", "travel": "travel", "refunds": "Refund desk"}


def in_a_folder_of_its_own(test, case):
    def run(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp_path = Path(folder).resolve()
            given = {"described": described_in(tmp_path), "tmp_path": tmp_path}
            names = [name for name in inspect.signature(test).parameters if name not in given]
            test(**{name: given[name] for name in inspect.signature(test).parameters if name in given}, **dict(zip(names, case)))

    return run


class LoadErrors(unittest.TestCase):
    """Every `test_` function above, once for each of its cases."""


for name, test in [(name, value) for name, value in globals().items() if name.startswith("test_")]:
    for number, case in enumerate(getattr(test, "cases", ((),))):
        setattr(LoadErrors, f"{name}_{number}", in_a_folder_of_its_own(test, case))


if __name__ == "__main__":
    unittest.main()
