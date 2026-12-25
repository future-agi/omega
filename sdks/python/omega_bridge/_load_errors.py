"""Why an agent or a graph of the project did not load: one line with the reason and its place, and the one step to do next.

It holds our own words, the kind of the error, files inside the project, line numbers, and the names of packages and variables. It holds
nothing of the error's own text: that can be a value that the project read (int("...") quotes it, a check lists the settings), and no mask
finds every one. The whole error is for the person's own terminal: the step says how to see it there.
"""
from importlib.machinery import PathFinder
from importlib.util import find_spec
from opcode import opmap
from pathlib import Path
import keyword
import os
import re
import sys


class LoadRefused(ValueError):
    """A graph Omega cannot load, already in words for the person: `hint` is the one step that repairs it."""

    def __init__(self, message, hint=None):
        super().__init__(message)
        self.hint = hint


class SourceFolder:
    """The project's src folder, for a module that nobody else has. Not a place on sys.path: a package there would go before a folder without
    an __init__.py that stands before it, also when src is the last one."""

    def __init__(self, folder):
        self.folder = str(folder)

    def find_spec(self, name, path=None, target=None):
        return PathFinder.find_spec(name, [self.folder]) if path is None else None

    @classmethod
    def serve(cls, folder):
        if str(folder) not in cls.served():
            sys.meta_path.append(cls(folder))

    @classmethod
    def served(cls):
        return [finder.folder for finder in sys.meta_path if type(finder) is cls]


def project_file(root, name):
    """`name` as a path from the project folder; None for a file that is not the project's own."""
    try:
        if not Path(name).is_absolute():
            return None  # "<frozen os>", "<string>"
        parts = Path(name).resolve().relative_to(root).parts
    except (OSError, TypeError, ValueError):
        return None
    installed = {"site-packages", "dist-packages", "node_modules"}
    return None if not parts or installed.intersection(parts) or parts[0].startswith(".") else "/".join(parts)


_NAME = r"[A-Za-z_][A-Za-z0-9_]{0,79}"


def _kind(error):
    """The name of an error's class, and where a text stops being JSON. A class can be made with any text as its name."""
    name = type(error).__name__
    name = name if re.fullmatch(_NAME, name) else "Exception"
    line, column = getattr(error, "lineno", None), getattr(error, "colno", None)
    if name == "JSONDecodeError" and type(line) is int and type(column) is int:
        return f"{name}: the text is not valid JSON, line {line} column {column}"
    return name


def _grammar(message):
    """The parser's sentence about a line of the source, without a word of the source."""
    said = str(message).splitlines()[0] if message else ""
    said = re.sub(r"\b(repeated|encoding|encoding problem): .*", r"\1", said.partition(" in file ")[0])
    said = re.sub(r"\bfuture feature \S+", "this future feature", said)
    said = re.sub(r"""(?<![A-Za-z0-9])(['"])((?:(?!\1).)*)\1""",
                  lambda found: found[0] if not re.search(r"[A-Za-z0-9]", found[2]) or keyword.iskeyword(found[2]) or found[2] == "print" else "", said)
    return re.sub(r"\s+", " ", said).strip() if len(said) <= 160 else ""


def _last_step(error):
    """The innermost frame that an error went through, as a step of its traceback."""
    step = error.__traceback__
    while step is not None and step.tb_next is not None:
        step = step.tb_next
    return step


def _parsed(error):
    """Whether Python's parser made a SyntaxError. One that code raises itself can have any text, and any file and line: it ends in a `raise`.
    Python leaves its own import out of a traceback, so for a file that the project imports the last step is the import."""
    step = _last_step(error)
    return step is None or step.tb_frame.f_code.co_code[step.tb_lasti] != opmap["RAISE_VARARGS"]


def _refusal(error):
    """The words of a check of the bridge itself, which are ours; None for an error of the project or of a package."""
    here, step = Path(__file__).resolve().parent, _last_step(error)
    own = step is not None and Path(step.tb_frame.f_code.co_filename).resolve().parent in (here, here / "adapters")
    return str(error) if own and type(error) in (ValueError, PermissionError) else None


def _dotted(name):
    """The name of a module, or None when it cannot be one."""
    return name if isinstance(name, str) and len(name) <= 200 and re.fullmatch(rf"{_NAME}(?:\.{_NAME})*", name) else None


def _own_module(root, name):
    """The file that a missing module would be when it belongs to a folder or a file of the project: "tools/search.py"; None for a package."""
    first, *rest = name.split(".")
    if not rest:
        return None
    try:
        spec = find_spec(first)
    except (ImportError, ValueError):
        spec = None
    places = [] if spec is None else [*(spec.submodule_search_locations or []), spec.origin]
    own = next((file for file in (project_file(root, place) for place in places if place) if file is not None), None)
    if own is None and spec is None and ((root / first).is_dir() or (root / f"{first}.py").is_file()):
        own = first
    return None if own is None else "/".join([own.removesuffix("/__init__.py").removesuffix(".py"), *rest]) + ".py"


def _run_it(root, error):
    """The command that shows a person the whole error in their own terminal: it imports the file that Omega loads, the first one on the way,
    under the same name and with the same folders of the project to import from. None where an import does not show it, as for an error of a
    function that Omega calls to get the graph."""
    step = error.__traceback__
    while step is not None and project_file(root, step.tb_frame.f_code.co_filename) is None:
        step = step.tb_next
    if step is None or step.tb_frame.f_code.co_name != "<module>":
        return None
    module, file = _dotted(step.tb_frame.f_globals.get("__name__")), project_file(root, step.tb_frame.f_code.co_filename)
    folders = [folder for folder in dict.fromkeys(project_file(root, entry) for entry in (*sys.path, *SourceFolder.served())) if folder is not None]
    if module is None or not all(re.fullmatch(r"[\w./-]+", folder) for folder in folders):
        return None
    run = f"import {module}"
    if Path(file).stem not in (module.rsplit(".", 1)[-1], "__init__"):
        # A file that no import can name ("my-agents/tutor.py") is loaded by its path.
        if re.fullmatch(r"[\w ./-]+", file) is None:
            return None
        run = f"import runpy; runpy.run_path('{file}')"
    paths = f"import sys; sys.path[1:1] = {folders}; " if folders else ""
    return f'{_shown(root, sys.executable)} -c "{paths}{run}"'


def _place(root, error):
    """The last line of the project's own code the error went through: "agent/graph.py:12"."""
    place, step = None, error.__traceback__
    while step is not None:
        file = project_file(root, step.tb_frame.f_code.co_filename)
        if file is not None:
            place = f"{file}:{step.tb_lineno}"
        step = step.tb_next
    return place


_KEY = re.compile(r"\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)\b")
_RESERVED = ("FI_", "OMEGA_", "PYTHON")


def _chain(error):
    """The error, then what led to it, as Python prints them."""
    seen = []
    while error is not None and len(seen) < 8:
        seen.append(error)
        error = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    return seen


def _read_from_environment(error):
    """NAME of an os.environ["NAME"] that is not there."""
    step = error.__traceback__
    while step is not None and step.tb_next is not None:
        step = step.tb_next
    name = error.args[0] if error.args else None
    return name if step is not None and step.tb_frame.f_globals.get("__name__") == "os" and isinstance(name, str) else None


def _missing_setting(error):
    """The variable of a pydantic settings field that has no value: openai_api_key is OPENAI_API_KEY. Of the error only the field's name is read."""
    try:
        fields = [item["loc"][-1] for item in error.errors() if item["type"] == "missing" and item["loc"]]
    except Exception:
        return None
    return next((name for name in (str(field).upper() for field in fields) if _KEY.fullmatch(name)), None)


def asked_for(error):
    """The variable that the project, or a library for it, could not do without while it loaded: os.environ["NAME"], a field of its
    settings, or a key that the message names. None when the environment has it."""
    for each in _chain(error):
        if isinstance(each, KeyError):
            name = _read_from_environment(each)
        else:
            name = _missing_setting(each) if type(each).__name__ == "ValidationError" else None
            if name is None:
                try:
                    found = _KEY.search(str(each))
                except Exception:
                    found = None
                name = None if found is None else found[0]
        if name and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and not name.upper().startswith(_RESERVED) and not os.environ.get(name):
            return name
    return None


def _shown(root, file):
    """A command's path as typed in the project folder."""
    try:
        return str(Path(file).relative_to(root))
    except ValueError:
        return str(file)


def _is_named(file, module):
    """Whether the project's list of packages names the one that has `module`; a package can have another name than its module."""
    def plain(text):
        return re.sub(r"[-_.]+", "-", text).lower()

    try:
        return plain(module) in plain(file.read_text(errors="replace"))
    except OSError:
        return True


def install_hint(root, package=None, module=None):
    """How to install `package`, or without one what the project itself asks for, in the Python that Studio runs. `module` is the import
    that failed: when the project's own list does not name it, the command alone does not bring it."""
    version = ".".join(str(part) for part in sys.version_info[:3])
    folder = "Scripts" if os.name == "nt" else "bin"
    runs = f"Studio runs {_shown(root, sys.executable)} ({version})"
    own = package or ("-e ." if (root / "pyproject.toml").is_file() else "-r requirements.txt" if (root / "requirements.txt").is_file() else None)
    if sys.prefix != sys.base_prefix or (Path(sys.prefix) / "conda-meta").is_dir():
        if own is None:
            return f"{runs}. Install the package it needs there, then start Omega again."
        pip = f"{_shown(root, sys.executable)} -m pip install" if find_spec("pip") is not None else "uv pip install"
        listed = "pyproject.toml" if own == "-e ." else "requirements.txt"
        if package is None and module is not None and not _is_named(root / listed, module):
            return f"{runs}. Check that {listed} names the package that has {module}, run `{pip} {own}`, then start Omega again."
        return f"{runs}. Run `{pip} {own}`, then start Omega again."
    for name in ("venv", "env"):
        if (root / name / folder).is_dir():
            activate = f"{name}\\Scripts\\activate" if os.name == "nt" else f"source {name}/bin/activate"
            return f"{runs}, because ./{name} is not active. Run `{activate}`, then start Omega again."
    if (root / "uv.lock").is_file():
        return f"{runs}, because this folder has no .venv. Run `uv sync` in it, then start Omega again."
    make = "python -m venv .venv" if os.name == "nt" else "python3 -m venv .venv"
    python = ".venv\\Scripts\\python.exe" if os.name == "nt" else ".venv/bin/python"
    return (f"{runs}, because this folder has no .venv. Run `{make}`, then `{python} -m pip install {own or '<the packages it needs>'}`, "
            "and start Omega again.")


def load_error(root, error, subject=None, asked=None):
    """What `describe` says of a graph that did not load. `subject` names the export that was read, for a refusal that came from Omega and
    not from the project's code. `asked` is the key that the project's code could not do without (asked_for)."""
    if isinstance(error, LoadRefused):
        return {"code": "module_failed", "message": str(error), "hint": error.hint}
    if isinstance(error, SyntaxError):
        file = project_file(root, error.filename)
        if file is not None and _parsed(error):
            column, said = f":{error.offset}" if error.offset else "", _grammar(error.msg)
            return {"code": "module_failed", "message": f"{file}:{error.lineno or 1}{column} has a syntax error{f': {said}' if said else ''}",
                    "hint": f"Correct line {error.lineno or 1} of {file} and save the file."}
    place = _place(root, error)
    if isinstance(error, SystemExit):
        return {"code": "module_failed", "message": f"{(place or 'The file').split(':')[0]} ends the program while it is loaded",
                "hint": 'Put that part under `if __name__ == "__main__":` and save the file.'}
    if place is None:
        said = _refusal(error) or _kind(error)
        return {"code": "module_failed", "message": said if subject is None else f"{subject}: {said}", "hint": None}
    file, line = place.rsplit(":", 1)
    module = _dotted(error.name) if isinstance(error, ModuleNotFoundError) else None
    if module is not None:
        own = _own_module(root, module)
        if own is not None:
            return {"code": "module_failed", "message": f"{own} is not in this project ({place})", "hint": f"Correct line {line} of {file} and save the file."}
        return {"code": "module_failed", "message": f"ModuleNotFoundError: No module named '{module}' ({place})",
                "hint": install_hint(root, module=module.split(".")[0])}
    if asked is not None:
        # The loader adds the step that gives the key here (packages/studio/src/boundary/protected-project-loader.ts).
        hint = f"{file} line {line} needs {asked}."
    else:
        command = _run_it(root, error)
        see = "" if command is None else f" To see the whole error, run `{command}`."
        hint = f"Line {line} of {file} stopped it.{see} Repair the cause and save the file."
    # The Store that a graph gets while it is described refuses a write, in words of ours.
    said = _refusal(error) if isinstance(error, PermissionError) else None
    return {"code": "module_failed", "message": f"{_kind(error)}{'' if said is None else f': {said}'} ({place})", "hint": hint}
