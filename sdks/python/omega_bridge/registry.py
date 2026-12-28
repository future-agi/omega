"""Trusted adapter catalog, AST selection and frozen wire-contract validation."""
import ast
import errno
import hashlib
import importlib
import importlib.machinery
import importlib.util
import inspect
import json
import keyword
import logging
import os
import re
import shutil
import site
import stat
import sys
import sysconfig
import threading
import unicodedata
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from tempfile import mkdtemp
from types import ModuleType
from typing import NamedTuple

from omega_bridge import persistence
from omega_bridge._load_errors import LoadRefused, SourceFolder, install_hint, project_file


class Found(NamedTuple):
    agent: object
    entry: dict[str, object]


class ContractError(ValueError):
    """Something breaks a rule of the bridge. The whole catalog is refused for it, and the text names no part of the project."""


def require(condition):
    if not condition:
        raise ContractError("Invalid adapter contract")


def json_value(value):
    require(json.loads(json.dumps(value, allow_nan=False)) == value)
    return value


class _WireNumber(str):
    """A number token in a sizing-only parse, never passed to an adapter."""


def _compact_json_size(value):
    size = 0
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, _WireNumber):
            size += len(item)
        elif isinstance(item, dict):
            size += 2 + max(0, len(item) - 1) + len(item)
            for key, child in item.items():
                pending.append(key)
                pending.append(child)
        elif isinstance(item, list):
            size += 2 + max(0, len(item) - 1)
            pending.extend(item)
        else:
            size += len(json.dumps(item, allow_nan=False, ensure_ascii=False).encode("utf-8"))
    return size


def _plain_text(value, limit):
    """A non-empty string of at most `limit` characters with no control (Cc) or format (Cf) character."""
    return (isinstance(value, str) and 0 < len(value) <= limit
            and not any(unicodedata.category(char) in ("Cc", "Cf") for char in value))


def valid_server_auth_user(value):
    """The server-only `serverAuthUser` of a run request, normalised, or None (the run then has no identity).

    Shape `{identity, permissions?, display?: {name?, email?}}`: identity 1 to 256 characters, at most 64
    permissions of 1 to 128 characters with no whitespace, no control or format character anywhere. A bad
    identity or permission drops the whole identity (the key name only is logged); unknown keys and a bad display
    name or email are dropped. Never raises, never echoes a value.
    """
    if value is None:
        return None

    def refuse(key):
        logging.getLogger("omega_bridge").warning("serverAuthUser dropped: invalid %s", key)
        return None

    if not isinstance(value, dict):
        return refuse("serverAuthUser")
    if not _plain_text(value.get("identity"), 256):
        return refuse("identity")
    permissions = value.get("permissions", [])
    # The host (studio receipts/auth-user.ts PERMISSION, [A-Za-z0-9:._*-]) is the gate; this wider bound is deliberate.
    if (not isinstance(permissions, list) or len(permissions) > 64
            or not all(_plain_text(item, 128) and not any(char.isspace() for char in item) for item in permissions)):
        return refuse("permissions")
    user = {"identity": value["identity"], "permissions": list(permissions)}
    display = value.get("display")
    if isinstance(display, dict):
        for source, target in (("name", "display_name"), ("email", "email")):
            if _plain_text(display.get(source), 256):
                user[target] = display[source]
            elif source in display:
                refuse("display." + source)
    return user


_FREE_NAME_BYTES = 128


def _free_text(value):
    return isinstance(value, str) and len(value.encode("utf-8")) <= _FREE_NAME_BYTES


def _free_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _only(value, allowed):
    return isinstance(value, dict) and set(value) <= set(allowed)


def content_free_native(payload):
    """True when a `native` frame payload is on the metadata-only lane's positive allowlist (owner default-on K4): mode,
    namespace, node names, steps, task and message ids and statuses, byte lengths and tool names, each text at most 128
    bytes. Deny by default: any other field, shape or type is False and the frame is not sent."""
    if not isinstance(payload, dict) or not _only(payload, ("mode", "ns", "data", "text")):
        return False
    mode, data = payload.get("mode"), payload.get("data")
    if not isinstance(payload.get("ns"), list) or not all(map(_free_text, payload["ns"])):
        return False
    if mode in ("values", "custom"):
        return _only(data, ("bytes",)) and _free_int(data.get("bytes")) and "text" not in payload
    if mode == "updates":
        return (_only(data, ("nodes",)) and isinstance(data.get("nodes"), list) and "text" not in payload
                and all(_only(node, ("node", "bytes")) and _free_text(node.get("node")) and _free_int(node.get("bytes")) for node in data["nodes"]))
    if mode == "messages":
        if payload.get("text") != "" or not isinstance(data, list) or len(data) != 2:
            return False
        chunk, meta = data
        return (_only(chunk, ("type", "id", "bytes", "tool_names")) and _free_text(chunk.get("type")) and _free_int(chunk.get("bytes"))
                and ("id" not in chunk or _free_text(chunk["id"])) and isinstance(chunk.get("tool_names"), list) and all(map(_free_text, chunk["tool_names"]))
                and _only(meta, ("langgraph_node", "langgraph_step")) and ("langgraph_node" not in meta or _free_text(meta["langgraph_node"]))
                and ("langgraph_step" not in meta or _free_int(meta["langgraph_step"])))
    if mode != "debug" or "text" in payload or not _only(data, ("type", "step", "timestamp", "payload")) or not isinstance(data.get("payload"), dict):
        return False
    inner = data["payload"]
    if not (data.get("step") is None or _free_int(data.get("step"))) or not (data.get("timestamp") is None or _free_text(data.get("timestamp"))):
        return False
    named = lambda value: value is None or _free_text(value)
    if data.get("type") == "checkpoint":
        return (_only(inner, ("step", "next", "tasks")) and (inner.get("step") is None or _free_int(inner.get("step")))
                and isinstance(inner.get("next"), list) and all(map(_free_text, inner["next"])) and isinstance(inner.get("tasks"), list)
                and all(_only(task, ("id", "name")) and named(task.get("id")) and named(task.get("name")) for task in inner["tasks"]))
    return (data.get("type") in ("task", "task_result") and _only(inner, ("id", "name", "status")) and named(inner.get("id")) and named(inner.get("name"))
            and inner.get("status", "ok") in ("ok", "error"))


def valid_configurable(value, request_json=None, check_size=True):
    """User settings, capped at 64 KiB of compact UTF-8 JSON.

    Preserve the client's number tokens when the HTTP request is available:
    Python's reserialization changes e.g. 1e-7 to 1e-07 and 0.000001 to 1e-06.
    Strings/keys still use compact Unicode JSON, independent of wire escaping.
    """
    if not isinstance(value, dict) or any(
            not isinstance(key, str) or key.startswith(("__", "langgraph_auth_")) or key in
            {"thread_id", "checkpoint_id", "checkpoint_ns", "checkpoint_map"} for key in value):
        return False
    try:
        encoded = json.dumps(value, allow_nan=False, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        size = len(encoded)
        if request_json is not None:
            sizing = json.loads(request_json, parse_int=_WireNumber, parse_float=_WireNumber)
            size = _compact_json_size(sizing["configurable"])
        # Admission sizes the request bytes once; later in-process re-checks (check_size=False) verify shape only,
        # because Python reserializes number tokens (1e-7 -> 1e-07) and would refuse an admitted exact-boundary value.
        return (not check_size or size <= 65536) and json.loads(encoded) == value
    except (ValueError, TypeError, RecursionError):
        return False


MAX_RECURSION_LIMIT = 2 ** 31 - 1


def valid_recursion_limit(value):
    """A positive JSON integer (never a bool or float); LangGraph itself rejects anything below 1."""
    return type(value) is int and 1 <= value <= MAX_RECURSION_LIMIT


def valid_checkpoint_namespace(value):
    """Root, or bounded printable SDK node:task components separated by pipes."""
    if not isinstance(value, str) or len(value) > 1024 or (value and not value.isprintable()):
        return False
    return not value or all(name and separator and task for name, separator, task in
                            (part.partition(":") for part in value.split("|")))


def valid_replay_namespace(value):
    """Root, or pipe-separated declared-subgraph segments: a bare `name` (a checkpointer=True child's own stable
    namespace) or `name:task` (a child with the inherited checkpointer). Native replays from either."""
    if not isinstance(value, str) or len(value) > 1024 or (value and not value.isprintable()):
        return False
    # Bare `name` or `name:task`; a third colon part never names a segment.
    return not value or all(name and (not separator or (task and ":" not in task)) for name, separator, task in
                            (part.partition(":") for part in value.split("|")))


def entry_name(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", value) is not None


def validate_entry(entry):
    require(isinstance(entry, dict))
    json_value(entry)
    require(entry_name(entry["id"]) and isinstance(entry["label"], str) and bool(entry["label"].strip()))
    require(entry["framework"] is None or isinstance(entry["framework"], str))
    require(entry["state"] in ("native", "save", "replay") and isinstance(entry["interrupts"], bool))
    require(isinstance(entry["streams"], list) and all(s in ("message", "update", "custom") for s in entry["streams"]))
    require(isinstance(entry["requiredEnv"], list) and
            all(isinstance(n, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", n) for n in entry["requiredEnv"]))
    optional = entry.get("optionalEnv", [])
    require(isinstance(optional, list) and
            all(isinstance(n, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", n)
                and not n.upper().startswith(("FI_", "OMEGA_", "PYTHON")) for n in optional))
    require(all(isinstance(entry[key], dict) for key in ("inputSchema", "graph", "contextSchema") if key in entry))
    require("description" not in entry or _graph_description(entry["description"]))
    require("loadError" not in entry)


def sync_hook(hook):
    return callable(hook) and not any(check(target)
        for target in (hook, getattr(hook, "__call__", None))
        for check in (inspect.iscoroutinefunction, inspect.isasyncgenfunction, inspect.isgeneratorfunction))


def supports_thread_copy(adapter, agent):
    return (all(sync_hook(getattr(adapter, name, None)) for name in ("supports_thread_copy", "copy_thread"))
            and adapter.supports_thread_copy(agent) is True)


def supports_thread_fork(adapter, agent):
    """A fork is a copy that stops at a root checkpoint: the adapter's copy hook must take it, and native replay must hold."""
    try:
        takes = "checkpoint_id" in inspect.signature(adapter.copy_thread).parameters
    except (AttributeError, TypeError, ValueError):
        return False
    return takes and supports_thread_copy(adapter, agent) and supports_native_replay(adapter, agent)


def supports_native_replay(adapter, agent):
    return (sync_hook(getattr(adapter, "supports_native_replay", None))
            and inspect.iscoroutinefunction(getattr(adapter, "native_history", None))
            and inspect.isasyncgenfunction(getattr(adapter, "replay", None))
            and adapter.supports_native_replay(agent) is True)


def supports_pending_interrupts(adapter, agent):
    """The HEAD's pending interrupt ids: any adapter-owned native state, with or without replay's other conditions."""
    return (supports_native_replay(adapter, agent)
            and inspect.iscoroutinefunction(getattr(adapter, "native_pending_interrupts", None)))


def supports_state_edit_continue(adapter, agent):
    return (sync_hook(getattr(adapter, "supports_state_edit_continue", None))
            and inspect.isasyncgenfunction(getattr(adapter, "run", None))
            and adapter.supports_state_edit_continue(agent) is True)


def load_adapters():
    adapters = {}
    for file in sorted(Path(__file__).with_name("adapters").glob("*.py")):
        if file.stem.startswith("_") or not file.stem.isidentifier():
            continue
        require(file.is_file() and not file.is_symlink())
        adapter = importlib.import_module("omega_bridge.adapters." + file.stem)
        require(isinstance(adapter.ADAPTER_ID, str) and bool(adapter.ADAPTER_ID.strip()) and
                adapter.ADAPTER_ID not in adapters)
        require(isinstance(adapter.IMPORT_ROOTS, tuple) and bool(adapter.IMPORT_ROOTS))
        require(all(isinstance(root, str) and root.isidentifier() for root in adapter.IMPORT_ROOTS))
        require(callable(adapter.find) and inspect.isasyncgenfunction(adapter.run))
        require(not hasattr(adapter, "forget") or inspect.iscoroutinefunction(adapter.forget))
        for name in ("supports_thread_copy", "copy_thread", "supports_native_replay", "supports_state_edit_continue"):
            require(not hasattr(adapter, name) or sync_hook(getattr(adapter, name)))
        require(not hasattr(adapter, "native_history") or inspect.iscoroutinefunction(adapter.native_history))
        require(not hasattr(adapter, "replay") or inspect.isasyncgenfunction(adapter.replay))
        adapters[adapter.ADAPTER_ID] = adapter
    return [adapters[key] for key in sorted(adapters)]


def _project_files(root, wanted=lambda name: name.endswith(".py")):
    """The project's Python files (or the ones `wanted`), without what belongs to an environment, a build or the tests."""
    paths = []
    excluded = {"venv", "env", "node_modules", "__pycache__", "build", "dist", "tests"}
    for directory, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in excluded
                         and not Path(directory, d).is_symlink())
        paths.extend(Path(directory, name) for name in files if wanted(name))
    return sorted(paths)


def _is_settings(name):
    return name.startswith(".env") or name.endswith((".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf"))


class _Scan:
    """Which files were run to look for agents and hold none. Studio starts this process again at every save of any file, and a
    script beside the agent would do its work each time. What was found counts only while nothing changed that could make an agent
    of such a file: the project's Python files, its settings files (.env among them) and the names of the variables that are set.
    So a look without the project's keys says nothing about the one with them, which Studio starts next. The host removes the file
    when Studio starts anew (forgetBridgeScan). A file that reads the environment itself is not remembered at all."""

    def __init__(self, file, root, adapters):
        self.file, self.root, self.without = file, root, []
        digest = hashlib.sha256(json.dumps([sys.version, [adapter.ADAPTER_ID for adapter in adapters]]).encode())
        for path in _project_files(root):
            if path.is_file() and not path.is_symlink():
                digest.update(json.dumps([str(path.relative_to(root)), hashlib.sha256(path.read_bytes()).hexdigest()]).encode())
        self.settings = self._settings()
        digest.update(json.dumps(self.settings).encode())
        self.digest = digest.hexdigest()
        # Names only, never a value; the bridge's own ones say nothing about the project.
        names = sorted(name for name, value in os.environ.items() if value and not name.startswith("OMEGA_BRIDGE_"))
        self.look = hashlib.sha256(json.dumps(names).encode()).hexdigest()
        try:
            kept = json.loads(file.read_bytes())
            self.looks = {str(look): [str(name) for name in found] for look, found in kept["looks"].items()} if kept["files"] == self.digest else {}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            self.looks = {}
        self.known = set(self.looks.get(self.look, ()))

    def _settings(self):
        """How the settings files lie there, not what they hold."""
        found = []
        for path in _project_files(self.root, _is_settings):
            try:
                stat = path.stat()
            except OSError:
                continue
            found.append([str(path.relative_to(self.root)), stat.st_size, stat.st_mtime_ns])
        return found

    def empty(self, name, source):
        if not re.search(rb"environ|getenv|dotenv", source):
            self.without.append(name)

    def keep(self):
        # A settings file saved while the files ran: nobody knows which of its texts they read.
        if not self.without or self._settings() != self.settings:
            return
        said = {name for found in self.looks.values() for name in found}
        self.looks[self.look] = sorted(self.known.union(self.without))
        temporary = self.file.with_name(self.file.name + ".new")
        temporary.write_text(json.dumps({"files": self.digest, "looks": self.looks}))
        os.replace(temporary, self.file)
        for name in self.without:
            if name not in said:
                print(name + ": this file was run to look for an agent and holds none. It is run again only when a Python or settings "
                      "file of the project changes, when a key is given, or when Omega is started again. Put work that must not run "
                      'then under `if __name__ == "__main__":`.', file=sys.stderr)


def candidates(root, roots):
    for file in _project_files(root):
        if (file.is_symlink() or not file.is_file() or file.name == "conftest.py"
                or file.name.startswith("test_") or file.name.endswith("_test.py")):
            continue
        parts = file.relative_to(root).with_suffix("").parts
        parts = parts[:-1] if parts[-1] == "__init__" else parts
        if not parts or not all(part.isidentifier() for part in parts):
            continue
        imports = set()
        source = file.read_bytes()
        try:
            tree = ast.parse(source)
        except (SyntaxError, ValueError):
            # Its import then fails with the same reason: only a file that names a framework is worth telling.
            tree = ast.Module(body=[], type_ignores=[])
            imports.update(name for name in roots if re.search(rb"(?m)^\s*(?:from|import)\s+" + name.encode() + rb"\b", source))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                imports.add(node.module.split(".")[0])
        if imports & roots:
            yield ".".join(parts), imports, file


def _graph_description(value):
    # Studio's rule: at most 4096 UTF-16 code units, not blank (a byte-order mark is blank there too).
    return (isinstance(value, str) and len(value.encode("utf-16-le", "surrogatepass")) <= 8192
            and bool(re.sub(r"[\s\ufeff]", "", value)))


def _selected_graph(target):
    """A langgraph.json graphs value: "path:attr", or LangGraph's {"path": ..., "description": ...} object."""
    if not isinstance(target, dict):
        return target, None
    require("path" in target and set(target) <= {"path", "description"})
    require("description" not in target or _graph_description(target["description"]))
    return target["path"], target.get("description")


def _import_folder(name, file):
    """The folder that has to be on sys.path for `name` to be `file`."""
    return file.parents[name.count(".") + (file.name == "__init__.py")]


def _module_file(root, parts, folders):
    """A dotted module's file: in the project, in its src folder (where `langgraph new` and packaged projects keep their code),
    then in each local dependency and its src folder. None when there is none."""
    for folder in dict.fromkeys(place for base in (root, *folders) for place in (base, base / "src")):
        stem = folder.joinpath(*parts)
        for file in (stem / "__init__.py", stem.with_suffix(".py")):
            if file.exists() or file.is_symlink():
                return file
    return None


def _selected_target(root, target, dotted=False, folders=()):
    require(isinstance(target, str) and target.count(":") == 1)
    path, export = target.split(":")
    require(export.isidentifier() and not export.startswith("_") and not keyword.iskeyword(export))
    if path.startswith("./"):
        require(path.endswith(".py"))
        parts = path[2:-3].split("/")
    else:
        # Graph selectors only (dotted=True): a dotted module ref ("pkg.graph"; langgraph-cli treats a ref without
        # "/" as a module), resolved only under this root (_module_file), a package's __init__.py first as Python's own finder does.
        # Embed selectors stay path-only ("./file.py:fn"); a provider string is not a selector (_embed_provider).
        require(dotted)
        parts = path.split(".")
    require(all(part.isidentifier() and not keyword.iskeyword(part) for part in parts))
    file = root.joinpath(*parts).with_suffix(".py") if path.startswith("./") else _module_file(root, parts, folders)
    if dotted and (file is None or not (file.exists() or file.is_symlink())):
        # Only this graph is refused: a file that is not there says nothing about the others.
        raise (LoadRefused(f"{path} is not in this project", "Correct the path of this graph in langgraph.json and save.") if path.startswith("./") else
               LoadRefused(f"The module {path} is not in this project (looked in the project folder and in ./src)",
                           "Correct the module of this graph in langgraph.json and save."))
    require(file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(root))
    for directory in file.parents:
        if directory == root:
            break
        require(not directory.is_symlink() and not (directory / "__init__.py").is_symlink())
    modules = parts[:-1] if parts[-1] == "__init__" else parts
    require(bool(modules))
    return ".".join(modules), export, file


_EMBED_PROVIDER = re.compile(r"[a-z][a-z0-9_-]{0,63}")


def _interpreter_site_dirs():
    """The running interpreter's own package directories: where an installed langchain lives, even inside the project's .venv."""
    found = set()
    for getter in (site.getsitepackages, lambda: [site.getusersitepackages()]):
        try:
            found.update(Path(entry).resolve() for entry in getter())
        except Exception:
            pass
    for key in ("purelib", "platlib"):
        entry = sysconfig.get_paths().get(key)
        if entry:
            found.add(Path(entry).resolve())
    return found


def _embed_provider(root, value, dependency_dirs=()):
    """A store.index.embed that names no file: "<provider>:<model>", split at the first colon as langchain's init_embeddings does.

    Only the shape and langchain's own provider table are checked here; the embedder is built when the Store opens, so a
    missing key or provider package fails the run that opens the Store, not the catalog. A missing langchain and a langchain
    release that names no provider table are each one fixed message that echoes no part of the value.
    """
    provider, separator, model = value.partition(":")
    require(separator == ":" and _EMBED_PROVIDER.fullmatch(provider) is not None and 1 <= len(model) <= 256
            and model.isprintable() and not any(character.isspace() for character in model))
    try:
        # A langchain package in the project root or a local dependency directory would shadow the installed one: find it
        # without importing, refuse it. The directory that holds the package decides: an installed langchain sits in the
        # interpreter's own site-packages, which stays a valid home when that directory is under the root (.venv).
        spec = importlib.util.find_spec("langchain")
        locations = [] if spec is None else [spec.origin, *(spec.submodule_search_locations or ())]
        if not locations or any(location is None for location in locations):
            raise ImportError
        holders = {Path(location).resolve().parent.parent if Path(location).name == "__init__.py" else Path(location).resolve().parent
                   for location in locations}
        local = {root, *dependency_dirs}
        installed = _interpreter_site_dirs()
        if any(holder in local and holder not in installed for holder in holders):
            raise ImportError
        module = importlib.import_module("langchain.embeddings.base")
    except ImportError:
        raise ValueError("A provider-string store.index.embed needs the installed langchain package") from None
    table = getattr(module, "_BUILTIN_PROVIDERS", None) or getattr(module, "_SUPPORTED_PROVIDERS", None)
    if table is None:
        raise ValueError("A provider-string store.index.embed does not support this installed langchain release")
    require(provider in table)
    return value


class _SelectedImports:
    """Preflight selected names, then guard those same names through parent imports."""

    def __init__(self):
        self.expected = {}  # Qualified name -> source file, or namespace directory.
        self.active = False  # Only during guard(): a copied-out guard is inert afterwards.

    def _check(self, spec, name, expected):
        require(type(spec) is importlib.machinery.ModuleSpec and spec.name == name)
        if expected.is_dir():
            require(spec.origin is None and spec.submodule_search_locations is not None and
                    expected in {Path(entry).resolve() for entry in spec.submodule_search_locations})
        else:
            require(type(spec.loader) is importlib.machinery.SourceFileLoader and spec.loader.name == name and
                    Path(spec.origin).resolve() == Path(spec.loader.path).resolve() == expected and
                    (spec.submodule_search_locations is not None) == (expected.name == "__init__.py"))

    def _resolve(self, name, path, *, preflight):
        # Only the filesystem finder and standard source/namespace loaders are supported.
        # An earlier meta finder that claims this name is not the policy checked below.
        for finder in sys.meta_path:
            if finder is self:
                continue
            if finder is importlib.machinery.PathFinder:
                # A dotted namespace spec needs a live parent in sys.modules. FileFinder
                # matches the last segment; use that probe only during import-free preflight.
                probe = name.rsplit(".", 1)[-1] if preflight else name
                spec = finder.find_spec(probe, path)
                expected = self.expected[name]
                self._check(spec, probe, expected)
                if expected.is_dir():
                    require(spec.loader is None)
                return spec
            require(finder.find_spec(name, path, None) is None)
        raise ValueError("No filesystem import policy for selected module")

    def _cached(self, name):
        module = sys.modules[name]
        # Even reading __spec__ can execute a LazyLoader module. Do not dispatch to
        # module subclasses or a regular module's optional __getattr__ hook.
        require(type(module) is ModuleType)
        attrs = vars(module)
        expected = self.expected[name]
        require(attrs.get("__name__") == name)
        spec = attrs.get("__spec__")
        self._check(spec, name, expected)
        require(attrs.get("__loader__") is spec.loader)
        if expected.is_dir():
            require(type(spec.loader) is getattr(importlib.machinery, "NamespaceLoader", None) and
                    attrs.get("__file__") is None and
                    expected in {Path(entry).resolve() for entry in attrs["__path__"]})
        else:
            require(Path(attrs["__file__"]).resolve() == expected)
        return attrs

    def add(self, name, file):
        parts = name.split(".")
        location = file.parent if file.name == "__init__.py" else file.with_suffix("")
        path = None
        for depth in range(1, len(parts) + 1):
            current = ".".join(parts[:depth])
            expected = file
            if depth < len(parts):
                package = location.parents[len(parts) - depth - 1]
                init = package / "__init__.py"
                expected = init if init.is_file() else package
            require(self.expected.setdefault(current, expected) == expected)
            if current in sys.modules:
                path = self._cached(current).get("__path__")
            else:
                path = self._resolve(current, path, preflight=True).submodule_search_locations
            if depth < len(parts):
                require(path is not None)
                path = list(path)

    def find_spec(self, fullname, path, target=None):
        if not self.active or fullname not in self.expected:
            return None
        require(target is None)
        # Recheck the actual full name and live __path__ *before* any loader runs,
        # including when a parent initializer imports its child before we get to it.
        spec = self._resolve(fullname, path, preflight=False)
        if spec.loader is None:
            return spec  # A namespace has no initializer.
        return importlib.util.spec_from_file_location(fullname, self.expected[fullname])

    @contextmanager
    def guard(self):
        # importlib must consult us first for every import during discovery, even after a
        # later insert(0). sys.meta_path is temporarily a guard-first view over the original
        # list: reads see the live original behind the guard, and every registration made
        # through the view lands in the original list, as one made through a saved
        # reference does. Exit restores the original object itself, unchanged otherwise.
        guard, original = self, sys.meta_path
        # Serializes view rewrites, so one thread's _apply cannot drop another's registration.
        lock = threading.RLock()

        def live():
            return [guard, *original]

        class GuardFirstFinders(list):
            def _sync(self):
                # Mirror for C-level readers; Python-level reads below are always live.
                list.__init__(self, live())

            def _apply(self, operation):
                # Index positions are the view's (the guard is 0); the guard stays first.
                with lock:
                    finders = live()
                    result = operation(finders)
                    original[:] = [finder for finder in finders if finder is not guard]
                    self._sync()
                    return result

            def __iter__(self):
                yield guard
                yield from (finder for finder in original if finder is not guard)

            def __len__(self):
                return len(original) + 1

            def __bool__(self):
                return True

            def __contains__(self, finder):
                return finder in live()

            def __getitem__(self, index):
                return live()[index]

            def __copy__(self):
                return live()

            # list's C-level storage can be stale after a registration through a saved
            # reference: every other read and comparison uses the live original too.
            def __reversed__(self):
                return reversed(live())

            def __add__(self, other):
                return live() + other

            def __radd__(self, other):
                return other + live()

            def __mul__(self, count):
                return live() * count

            __rmul__ = __mul__

            def __eq__(self, other):
                return live() == other

            def __ne__(self, other):
                return live() != other

            def __lt__(self, other):
                return live() < other

            def __le__(self, other):
                return live() <= other

            def __gt__(self, other):
                return live() > other

            def __ge__(self, other):
                return live() >= other

            __hash__ = None

            def __repr__(self):
                return repr(live())

            def copy(self):
                return live()

            def index(self, finder, *bounds):
                return live().index(finder, *bounds)

            def count(self, finder):
                return live().count(finder)

            def append(self, finder):
                with lock:
                    original.append(finder)
                    self._sync()

            def extend(self, finders):
                finders = [finder for finder in list(finders) if finder is not guard]
                with lock:
                    original.extend(finders)
                    self._sync()

            def __iadd__(self, finders):
                self.extend(finders)
                return self

            def insert(self, index, finder):
                index = index.__index__()
                with lock:
                    if index < 0:
                        index += len(self)
                    original.insert(max(0, index - 1), finder)
                    self._sync()

            def remove(self, finder):
                if finder is guard:
                    raise ValueError("the selected-import guard stays first during discovery")
                with lock:
                    original.remove(finder)
                    self._sync()

            def clear(self):
                with lock:
                    original.clear()
                    self._sync()

            def pop(self, index=-1):
                return self._apply(lambda finders: finders.pop(index))

            def __setitem__(self, index, value):
                self._apply(lambda finders: finders.__setitem__(index, value))

            def __delitem__(self, index):
                self._apply(lambda finders: finders.__delitem__(index))

            def __imul__(self, count):
                self._apply(lambda finders: finders.__imul__(count))
                return self

            def sort(self, **options):
                # The guard stays first, so only the original entries are ordered (or passed to a key).
                # Sort a copy: an in-place sort empties the list while a key function runs.
                with lock:
                    finders = list(original)
                    finders.sort(**options)
                    original[:] = finders
                    self._sync()

            def reverse(self):
                with lock:
                    original.reverse()
                    self._sync()

        view = GuardFirstFinders(live())
        sys.meta_path = view
        self.active = True
        try:
            yield
            # Rebinding sys.meta_path to another list bypassed the guard for later imports.
            require(sys.meta_path is view)
        finally:
            self.active = False
            sys.meta_path = original
            # A guard registered into the original list (e.g. via a saved copy) leaves with discovery.
            if any(finder is guard for finder in original):
                original[:] = [finder for finder in original if finder is not guard]

    def load(self, name):
        # Cache hits bypass finders. Recheck them before importlib touches them.
        parts = name.split(".")
        for depth in range(1, len(parts) + 1):
            current = ".".join(parts[:depth])
            if current in sys.modules:
                self._cached(current)
        module = importlib.import_module(name)
        self._cached(name)
        return module


# langgraph-api's http settings that omega serve enforces (cors, configurable_headers, disable_*) or refuses by name
# (mount_prefix, middleware_order, enable_custom_route_auth, logging_headers). The graph child ignores them.
HTTP_SERVE_KEYS = frozenset({
    "cors", "configurable_headers", "disable_assistants", "disable_mcp", "disable_meta", "disable_runs", "disable_store",
    "disable_threads", "disable_ui", "disable_webhooks", "mount_prefix", "middleware_order", "enable_custom_route_auth",
    "logging_headers",
})


def validate_checkpointer_ttl(checkpointer):
    """checkpointer.ttl (omega serve's thread sweep applies it, the bridge keeps owning the checkpoints) and/or checkpointer.serde
    (checkpointer_serde.py: the serializer every saver uses); at least one, and no other key."""
    if not isinstance(checkpointer, dict) or not checkpointer or set(checkpointer) - {"ttl", "serde"}:
        raise ValueError("Unsupported LangGraph checkpointer settings")
    if "ttl" not in checkpointer:
        return
    ttl = checkpointer["ttl"]
    if (not isinstance(ttl, dict) or "default_ttl" not in ttl
            or set(ttl) - {"strategy", "sweep_interval_minutes", "default_ttl"}):
        raise ValueError("Unsupported LangGraph checkpointer TTL settings")
    if "strategy" in ttl and (type(ttl["strategy"]) is not str or ttl["strategy"] != "delete"):
        raise ValueError("checkpointer.ttl strategy must be delete")
    for key in ("default_ttl", "sweep_interval_minutes"):
        # Whole minutes as Studio's JSON.parse sees them (60.0 and 1e2 are integral); bool is refused; 100 years at most.
        value = ttl.get(key)
        if key in ttl and (type(value) not in (int, float) or (type(value) is float and not value.is_integer())
                           or not 0 < value <= 52_560_000):
            raise ValueError(f"checkpointer.ttl {key} must be whole positive minutes, at most 52560000")


_CONFIG_KEYS = {"graphs", "$schema", "env", "store", "dependencies", "python_version", "api_version", "image_distro",
                "pip_config_file", "pip_installer", "keep_pkg_tools", "dockerfile_lines", "base_image", "ui", "ui_config",
                "auth", "checkpointer", "http", "webhooks"}
_API_VERSION = re.compile(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:(?:\.|)[A-Za-z][0-9A-Za-z]*)?", re.ASCII)
_API_VERSION_RANGE = re.compile(r"(?:~=|>~=)[ \t\n\r\f\v]*(.+)", re.ASCII)
# PEP 508 name, optional extras and optional version specifiers; never a URL, a VCS ref or a marker.
_REQUIREMENT = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]{1,128}\])?"
                          r"(?:[ \t\n\r\f\v]*(?:~=|==|!=|<=|>=|<|>|===)[ \t\n\r\f\v]*[A-Za-z0-9.*+!_-]{1,64}"
                          r"(?:[ \t\n\r\f\v]*,[ \t\n\r\f\v]*(?:~=|==|!=|<=|>=|<|>|===)[ \t\n\r\f\v]*[A-Za-z0-9.*+!_-]{1,64})*)?", re.ASCII)


def _project_path(root, value, *, directory):
    """A project-relative path that stays inside root: no "..", no absolute path, no symlink anywhere on it."""
    require(isinstance(value, str) and 0 < len(value) <= 512 and "\x00" not in value and not value.startswith("/"))
    parts = [part for part in value.split("/") if part not in ("", ".")]
    require(".." not in parts and "\\" not in value)
    path = root.joinpath(*parts)
    current = root
    for part in parts:
        current = current / part
        require(not current.is_symlink())
    require(path.is_dir() if directory else path.is_file())
    require(path.resolve().is_relative_to(root))
    return path


def _build_metadata(root, document):
    """Validate the langgraph-cli keys that only shape a build (Dockerfile) or the deployed server, as langgraph-cli
    0.4.43 validate_config does; none is applied here. Returns (descriptor `build`, local dependency directories).
    pip_config_file may hold index credentials: it is checked by path only and never opened."""
    build = {}
    dependencies = document.get("dependencies", [])
    require(isinstance(dependencies, list) and len(dependencies) <= 64)
    directories, requirements, local = [], [], []
    for item in dependencies:
        require(isinstance(item, str) and 0 < len(item) <= 256)
        if item.startswith("."):
            directory = _project_path(root, item, directory=True)
            require(directory.resolve() == directory)
            local.append(item)
            directories.append(directory)
        else:
            require(_REQUIREMENT.fullmatch(item) is not None)
            requirements.append(item)
    if dependencies and dependencies != ["."]:
        build["dependencies"] = {"local": local, "requirements": requirements}
    if "api_version" in document:
        version = document["api_version"]
        require(isinstance(version, str) and len(version) <= 64)
        ranged = _API_VERSION_RANGE.fullmatch(version)
        text = ranged[1].strip(" \t\n\r\f\v") if ranged else version
        match = _API_VERSION.fullmatch(text.split("-", 1)[0])
        require(match is not None)
        build["api_version"] = version
    if "image_distro" in document:
        require(document["image_distro"] in ("debian", "wolfi", "bookworm"))
        build["image_distro"] = document["image_distro"]
    if "pip_installer" in document:
        require(document["pip_installer"] in ("auto", "pip", "uv"))
        build["pip_installer"] = document["pip_installer"]
    if "keep_pkg_tools" in document:
        tools = document["keep_pkg_tools"]
        require(tools is True or (isinstance(tools, list) and len(tools) <= 3
                                  and all(tool in ("pip", "setuptools", "wheel") for tool in tools)))
        build["keep_pkg_tools"] = tools
    if "dockerfile_lines" in document:
        lines = document["dockerfile_lines"]
        require(isinstance(lines, list) and len(lines) <= 256
                and all(isinstance(line, str) and len(line) <= 4096 and "\x00" not in line for line in lines))
        build["dockerfile_lines"] = lines
    if "base_image" in document:
        image = document["base_image"]
        require(isinstance(image, str) and bool(image.strip()) and len(image) <= 512 and "\x00" not in image)
        build["base_image"] = image
    if "pip_config_file" in document:
        _project_path(root, document["pip_config_file"], directory=False)
        build["pip_config_file"] = document["pip_config_file"]
    if "ui" in document:
        ui = document["ui"]
        require(isinstance(ui, dict) and len(ui) <= 64 and all(
            isinstance(key, str) and isinstance(value, str) and len(key) <= 256 and len(value) <= 512
            for key, value in ui.items()))
        build["ui"] = ui
    if "ui_config" in document:
        config = document["ui_config"]
        require(isinstance(config, dict))
        json_value(config)
        build["ui_config"] = config
    return build, directories


def selected_catalog(root, config, adapters):
    require(config.is_file() and not config.is_symlink())
    document = json.loads(config.read_bytes())
    require(isinstance(document, dict))
    if set(document) - _CONFIG_KEYS:
        raise ValueError("Unsupported LangGraph configuration settings")
    require("$schema" not in document or isinstance(document["$schema"], str))
    # omega serve runs auth.path (omega_bridge/langgraph_auth.py); graphs run the same with or without it.
    require("auth" not in document or (isinstance(document["auth"], dict) and set(document["auth"]) == {"path"}
                                       and isinstance(document["auth"]["path"], str)))
    root = root.resolve()
    # Build-only keys and dependencies are validated here, before any project import. Nothing is installed.
    build, dependency_dirs = _build_metadata(root, document)
    # Metadata only; the interpreter is unchanged. langgraph-cli 0.4.43 config.py validate_config:
    # "major.minor" (an optional "-suffix" such as "-slim-bookworm"), at least 3.11, never bullseye.
    version = document.get("python_version", "3.11")
    match = isinstance(version, str) and re.fullmatch(r"([0-9]{1,3})\.([0-9]{1,3})(-[A-Za-z0-9-]{1,32})?", version)
    require(bool(match) and (int(match[1]), int(match[2])) >= (3, 11) and "bullseye" not in version)
    # Studio stages and masks these values before launching; discovery only validates.
    env = document.get("env", {})
    if isinstance(env, str):
        # A dotenv file path: Studio reads it, validates every name and stages the values; discovery only checks
        # that the path is a project-relative file name and never opens it.
        env_path = Path(env)
        require(bool(env) and "\x00" not in env and "\\" not in env and not env_path.is_absolute()
                and ".." not in env_path.parts)
        env = {}
    require(isinstance(env, dict) and len(env) <= 100)
    require(all(isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
                and not name.upper().startswith(("FI_", "OMEGA_", "PYTHON"))
                and isinstance(value, str) and "\x00" not in value for name, value in env.items()))
    if "checkpointer" in document:
        validate_checkpointer_ttl(document["checkpointer"])
        from omega_bridge import checkpointer_serde

        # Before any project import: the serializer every saver site uses, or LangGraph's default when no serde key is set.
        checkpointer_serde.configure(document["checkpointer"].get("serde"), root, present="serde" in document["checkpointer"])
    ttl = None
    store = document.get("store", {})
    if "store" in document:
        # One owned Store carries both settings: TTL reads and index search share its live-row filter.
        if not isinstance(store, dict) or not store or set(store) - {"ttl", "index"}:
            raise ValueError("Unsupported LangGraph store settings")
        if "ttl" in store:
            from omega_bridge.store_ttl import validate_store_ttl
            ttl = validate_store_ttl({"ttl": store["ttl"]})
    graphs = document.get("graphs")
    require(isinstance(graphs, dict) and 0 < len(graphs) <= 64)
    selectors, failed = [], {}
    # http.app is served by the agent server's own ASGI process; this child validates it and never imports it.
    # The other listed http keys and top-level webhooks are the agent server's to enforce (or refuse by name);
    # this child accepts their names and reads none of their values. Any other http key is refused.
    if "http" in document:
        http = document["http"]
        require(isinstance(http, dict) and not set(http) - HTTP_SERVE_KEYS - {"app"})
        if "app" in http:
            require(isinstance(http["app"], str) and http["app"].isascii())
            _selected_target(root, http["app"])
    # Validate every selector, including embedding code, before importing project code.
    for entry_id, value in graphs.items():
        require(entry_name(entry_id))
        target, description = _selected_graph(value)
        try:
            selectors.append((entry_id, *_selected_target(root, target, dotted=True, folders=dependency_dirs), description))
        except LoadRefused as error:
            failed[entry_id] = failed_entry(entry_id, error)
    index = provider_embed = None
    if "index" in store:
        settings = store["index"]
        require(isinstance(settings, dict) and {"embed", "dims"} <= set(settings) <= {"embed", "dims", "fields"})
        dims = settings["dims"]
        # Studio's JSON numbers make 2, 2.0 and 2e0 one value: accept exactly integral ones.
        require(type(dims) in (int, float) and 0 < dims <= 9007199254740991 and dims == int(dims))
        fields = settings.get("fields", ["$"])
        require(isinstance(fields, list) and all(isinstance(field, str) and field.strip() for field in fields))
        embed = settings["embed"]
        if isinstance(embed, str) and ".py:" not in embed:
            # LangGraph's provider form ("openai:text-embedding-3-small"): resolved when the Store opens.
            provider_embed = _embed_provider(root, embed, dependency_dirs)
        else:
            # LangGraph reads "path/to/file.py:function" with the "./" optional.
            embed_name, embed_export, embed_file = _selected_target(
                root, "./" + embed if isinstance(embed, str) and not embed.startswith("./") else embed)
        # sqlite 3.1.3 names Platform's fields option text_fields.
        index = {"dims": int(dims), "text_fields": fields}
    from omega_bridge.adapters import langgraph

    require(any(adapter is langgraph for adapter in adapters))
    imports = _SelectedImports()
    # langgraph-cli `dev`: the project root, then each local dependency directory, are put on sys.path.
    for directory in dependency_dirs:
        if str(directory) not in sys.path:
            sys.path.append(str(directory))
    if index is not None and provider_embed is None:
        imports.add(embed_name, embed_file)
    for _, name, _, file, _ in selectors:
        folder = _import_folder(name, file)
        if folder != root:
            # Right after the project: this source goes before a copy of it that is installed, as in an editable install.
            sys.path.insert(1, str(folder))
    source = root / "src"
    if any(file.is_relative_to(source) for _, _, _, file, _ in selectors) and not (source / "__init__.py").exists():
        # "./src/agent/graph.py" imports its own package as `agent`, also when nobody installed it.
        SourceFolder.serve(source)
    for _, name, _, file, _ in selectors:
        try:
            imports.add(name, file)
        except ContractError:
            raise LoadRefused(f"{project_file(root, file)} is hidden by another Python module with the name {name}",
                              "Rename the file or its folder, and correct langgraph.json.") from None
    catalog = failed
    with imports.guard():
        if provider_embed is not None:
            # A str index["embed"] is what the SDK's own Stores accept: they build the embedder when they open.
            index["embed"] = provider_embed
        elif index is not None:
            embed = vars(imports.load(embed_name)).get(embed_export)
            require(callable(embed))
            index["embed"] = embed
        for entry_id, name, export, file, description in selectors:
            subject = f"`{export}` in {project_file(root, file)}"
            try:
                module = imports.load(name)
                if export not in vars(module):
                    # Its own load error, never an autodiscovered fallback.
                    raise LoadRefused(f"{subject} does not exist", "Write the name of a compiled graph of that file in langgraph.json and save.")
                _require_compiled(vars(module)[export], subject)
                item = langgraph.select(module, export, factory=True)
                _require_saver(root)
            except ContractError:
                raise
            except (Exception, SystemExit) as error:
                # One graph that does not load says why under its own name; the others stay.
                failed[entry_id] = failed_entry(entry_id, error, subject)
                continue
            require(isinstance(item, Found))
            # A factory entry runs the graph its factory builds; its selected graph is its own.
            factory = langgraph._FACTORIES.get(item.agent, (None,))[0]
            require(item.entry["id"] == name + "." + export and export in vars(module) and
                    vars(module)[export] is (item.agent if factory is None else factory))
            if ttl is not None:
                langgraph._set_store_ttl(item.agent, ttl)
            # LangGraph calls every graph "LangGraph" that nobody named: its name in langgraph.json tells it from the others.
            label = entry_id if item.entry["label"] == "LangGraph" else item.entry["label"]
            entry = {**item.entry, "id": entry_id, "label": label, **({} if description is None else {"description": description}),
                     **({"build": build} if build else {})}
            validate_entry(entry)
            require(entry_id not in catalog and len(catalog) < 64)
            langgraph._set_store_index(item.agent, index)
            langgraph.own_checkpointer_notice(entry_id, item.agent)
            catalog[entry_id] = (entry, langgraph, item.agent)
    return dict(sorted(catalog.items()))


def shown_path(root, file):
    """A program's path as typed in the project folder, or from the home folder."""
    for base, start in ((root, ""), (os.path.expanduser("~"), "~/")):
        try:
            return start + str(Path(file).relative_to(base))
        except ValueError:
            continue
    return str(file)


def _require_compiled(value, subject):
    from langgraph.graph import StateGraph

    if isinstance(value, StateGraph):
        raise LoadRefused(f"{subject} is a StateGraph that is not compiled", "Name the result of its compile() in langgraph.json and save.")


def _require_saver(root):
    """The package that keeps a graph's threads is there before the graph is called ready: without it every run fails."""
    if persistence.active_target() is None and importlib.util.find_spec("langgraph.checkpoint.sqlite") is None:
        raise LoadRefused("The package langgraph-checkpoint-sqlite is missing: Omega keeps the threads of a graph with it",
                          install_hint(root, "langgraph-checkpoint-sqlite"))


def failed_entry(entry_id, error, subject=None):
    """The entry of a graph that did not load. bootstrap.py puts the words of `loadError` in place of the exception."""
    return {"id": entry_id, "label": entry_id, "framework": None, "state": "replay", "streams": [], "interrupts": False,
            "requiredEnv": [], "loadError": (error, subject)}, None, None


def discover(root, adapters, scan_file=None):
    config = root / "langgraph.json"
    if config.exists() or config.is_symlink():
        return selected_catalog(root, config, adapters)
    catalog = {}
    seen = set()
    roots = {root for adapter in adapters for root in adapter.IMPORT_ROOTS}
    scan = None if scan_file is None else _Scan(scan_file, root, adapters)
    for name, imports, file in candidates(root, roots):
        require(name not in seen)
        seen.add(name)
        if scan is not None and name in scan.known:
            continue
        try:
            module = importlib.import_module(name)
            if module.__name__ != name or Path(module.__file__ or "").resolve() != file:
                raise LoadRefused(f"{project_file(root, file)} is hidden by another Python module with the name {name}", "Rename the file.")
            results = [(adapter, adapter.find(module)) for adapter in adapters if imports.intersection(adapter.IMPORT_ROOTS)]
            for adapter, found in results:
                if found and getattr(adapter, "ADAPTER_ID", None) == "langgraph":
                    _require_saver(root)
        except (Exception, SystemExit) as error:
            # A file that does not load says why under its own name; the agents of the other files stay.
            entry_id = name if entry_name(name) else f"file-{len(seen)}"
            require(entry_id not in catalog and len(catalog) < 64)
            catalog[entry_id] = failed_entry(entry_id, error)
            continue
        holds = False
        for adapter, found in results:
            require(isinstance(found, tuple))
            holds = holds or bool(found)
            for item in found:
                require(isinstance(item, Found))
                validate_entry(item.entry)
                export = item.entry["id"].removeprefix(name + ".")
                require(item.entry["id"] == name + "." + export and export.isidentifier() and
                        not export.startswith("_") and export in vars(module) and vars(module)[export] is item.agent)
                require(item.entry["id"] not in catalog and len(catalog) < 64)
                if getattr(adapter, "ADAPTER_ID", None) == "langgraph":
                    adapter.own_checkpointer_notice(item.entry["id"], item.agent)
                catalog[item.entry["id"]] = (item.entry, adapter, item.agent)
        if scan is not None and not holds:
            scan.empty(name, file.read_bytes())
    if scan is not None:
        scan.keep()
    return dict(sorted(catalog.items()))


def state_parts(body):
    digest = lambda text: hashlib.sha256(text.encode("utf-8")).hexdigest()
    threaded = body["threadId"] is not None
    return ("adapters", digest(body["entryId"]), "threads" if threaded else "runs",
            digest(body["threadId"] if threaded else body["runId"]))


def thread_state(body, root):
    directory = root
    for part in state_parts(body):
        directory = directory / part
        require(not directory.is_symlink() and directory.resolve().is_relative_to(root))
        directory.mkdir(mode=0o700, exist_ok=True)
        require(not directory.is_symlink() and directory.resolve().is_relative_to(root))
    state = {key: body[key] for key in
             ("runId", "entryId", "threadId", "previous", "history", "resume", "traceparent", "contentLane")}
    for key in ("context", "durability", "streamModes", "configurable", "interruptBefore", "interruptAfter",
                "recursionLimit"):
        if key in body:
            state[key] = body[key]
    # Server-only identity for this invocation: normalised here, never stored by the bridge, never from input/configurable.
    if "serverAuthUser" in body:
        user = valid_server_auth_user(body["serverAuthUser"])
        if user is not None:
            state["serverAuthUser"] = user
    if "checkpointIdentity" in body:
        state["checkpointIdentity"] = True
    if "pauseMarker" in body:
        state["pauseMarker"] = True
    if body.get("taskStatus") is True:
        state["taskStatus"] = True
    if body.get("checkpoint_ns"):
        state["checkpoint_ns"] = body["checkpoint_ns"]
    if body.get("nativeStreams") is True:
        state["nativeStreams"] = True
        if body.get("nativeStreamModes") == ["debug"]:
            state["nativeStreamModes"] = ["debug"]
    return {**state, "dataDir": str(directory)}


def keep_pause_as_thread(root, entry_id, run_id):
    """Move a kept stateless pause from its run directory to the durable thread named by the run id.

    After this the ordinary thread paths (answer, continue, history, cancel, erase) address it unchanged. Returns False,
    changing nothing, when a thread of that id already exists.
    """
    source = state_parts({"entryId": entry_id, "threadId": None, "runId": run_id})
    target = state_parts({"entryId": entry_id, "threadId": run_id, "runId": run_id})
    origin, destination = root.joinpath(*source), root.joinpath(*target)
    require(origin.is_dir() and not origin.is_symlink() and origin.resolve().is_relative_to(root))
    if destination.exists() or destination.is_symlink():
        return False
    destination.parent.mkdir(mode=0o700, exist_ok=True)
    require(not destination.parent.is_symlink() and destination.parent.resolve().is_relative_to(root))
    os.rename(origin, destination)
    return True


def kept_pause_expired(body, root, now, ttl):
    """True when the thread this request names held a kept stateless pause that is past its TTL or already deleted for it."""
    directory = root.joinpath(*state_parts(body))
    if directory.is_symlink() or not directory.is_dir():
        return False
    if (directory / "deleted-pause.json").is_file():
        return True
    try:
        record = json.loads((directory / "kept-pause.json").read_text())
    except (OSError, ValueError):
        return False
    return isinstance(record, dict) and isinstance(record.get("createdAt"), (int, float)) and now - record["createdAt"] >= ttl


class UnsafeThreadPath(ValueError):
    pass


class ThreadCopySourceEmpty(Exception):
    """The copy's source thread has no native state in this process (it never ran): a definite answer, not a failure."""


class ThreadForkRefused(ValueError):
    """A fork the source cannot honor, answered by its code alone: checkpoint_not_found, thread_fork_subgraph_unsupported or
    thread_fork_markers_unsupported. Nothing about the checkpoint or the thread is carried."""

    CODES = ("checkpoint_not_found", "thread_fork_subgraph_unsupported", "thread_fork_markers_unsupported")

    def __init__(self, code):
        super().__init__(code)
        self.code = code


@contextmanager
def thread_scope(root, parts):
    if (not getattr(shutil.rmtree, "avoids_symlink_attacks", False)
            or "dir_fd" not in inspect.signature(shutil.rmtree).parameters
            or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY")
            or os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd
            or os.stat not in os.supports_follow_symlinks):
        raise UnsafeThreadPath("Descriptor-relative deletion unavailable")
    recover_checkpoint_rollbacks(root, parts)
    with ExitStack() as descriptors:
        parent = None
        for part in (str(root), *parts[:-1]):
            try:
                parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            except FileNotFoundError:
                yield None
                return
            except OSError as error:
                if error.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise UnsafeThreadPath("Unsafe thread scope") from None
                raise
            descriptors.callback(os.close, parent)
        try:
            mode = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False).st_mode
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISDIR(mode):
                raise UnsafeThreadPath("Unsafe thread scope")
        yield parent


# Functional interrupt origins are recovered from native writes, not a sidecar.
_ROLLBACK_FILES = ("checkpoints.sqlite3", "interrupt-refused.json", "static-interrupt.json",
                   "replay-interrupt.json", "state-edit.json", "state-edit-intent.json")
_ROLLBACK_SIDECARS = tuple("checkpoints.sqlite3" + suffix for suffix in ("-wal", "-shm", "-journal"))


def _checkpoint_scope(root, parts):
    require(len(parts) == 4 and parts[0] == "adapters" and parts[2] == "threads"
            and all(isinstance(part, str) and re.fullmatch(r"[0-9a-f]{64}", part)
                    for part in (parts[1], parts[3])))
    # Do not create directories: registration-window cancellation stays write-free.
    directory = root
    for part in parts:
        directory = directory / part
        if (directory.is_symlink() or not directory.resolve().is_relative_to(root)
                or (directory.exists() and not directory.is_dir())):
            raise UnsafeThreadPath("Unsafe checkpoint scope")
    for name in (*_ROLLBACK_FILES, *_ROLLBACK_SIDECARS):
        path = directory / name
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise UnsafeThreadPath("Unsafe checkpoint file")
    return directory


def _sync_checkpoint_path(path):
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _capture_checkpoint_rows(database, thread_id, *, checkpoint_id=None, replay=None, edit_checkpoint_id=None):
    """Only mutable head/selected-base writes, never historical checkpoint payloads.

    A suspended child can be newer than its root head. Keep that active subtree's
    namespace heads too, or trimming at the root ID would erase a pre-run pause.
    SDK checkpoint inserts are append-only, in uuid6 time order: the root rowid
    bounds this lookup to the current superstep, not all earlier child histories.
    """
    import sqlite3

    saved = {"thread_id": thread_id, "heads": [], "writes": []}
    if not database.exists():
        return saved
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as source:
        source.execute("BEGIN")  # The frontier and its writes share one read snapshot.
        tables = {name for (name,) in source.execute(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('checkpoints', 'writes')")}
        if not tables:
            return saved  # An opened but not yet initialized SDK saver.
        require(tables == {"checkpoints", "writes"})
        head = source.execute(
            "SELECT checkpoint_id, rowid FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' "
            "ORDER BY checkpoint_id DESC LIMIT 1", (thread_id,)).fetchone()
        if head is None:
            return saved
        roots = [head]
        if (checkpoint_id is None and isinstance(replay, list) and len(replay) == 3
                and replay[0] == thread_id and replay[2] == head[0] and isinstance(replay[1], str)):
            checkpoint_id = replay[1]
        if checkpoint_id is not None and checkpoint_id != head[0]:
            selected = source.execute(
                "SELECT checkpoint_id, rowid FROM checkpoints WHERE thread_id = ? "
                "AND checkpoint_ns = '' AND checkpoint_id = ?", (thread_id, checkpoint_id)).fetchone()
            if selected is not None:
                roots.append(selected)  # A replay can mutate an old root's pending writes.
        seen = set()
        for identity, rowid in roots:
            saved["heads"].append(["", identity])
            seen.add(("", identity))
            following = source.execute(
                "SELECT rowid FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' "
                "AND checkpoint_id > ? ORDER BY checkpoint_id LIMIT 1", (thread_id, identity)).fetchone()
            # Find only namespaces belonging to this root superstep. Old replay
            # selections use the next root as an upper bound, not all later runs.
            namespaces = source.execute(
                "SELECT DISTINCT checkpoint_ns FROM checkpoints NOT INDEXED "
                "WHERE rowid > ? AND rowid <= ? AND thread_id = ? AND checkpoint_ns != '' "
                "AND checkpoint_id > ? ORDER BY checkpoint_ns",
                (rowid, following[0] if following else source.execute(
                    "SELECT COALESCE(MAX(rowid), 0) FROM checkpoints").fetchone()[0], thread_id, identity))
            for (namespace,) in namespaces:
                child_head = source.execute(
                    "SELECT checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ? "
                    "ORDER BY checkpoint_id DESC LIMIT 1", (thread_id, namespace)).fetchone()[0]
                if (namespace, child_head) not in seen:
                    saved["heads"].append([namespace, child_head])
                    seen.add((namespace, child_head))
        # update_state can replace writes on its historical root base before
        # publishing the new checkpoint. It does not execute that base's child
        # tasks: capture exactly one extra checkpoint, not its historical subtree.
        if (edit_checkpoint_id is not None and ("", edit_checkpoint_id) not in seen
                and source.execute(
                    "SELECT 1 FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' "
                    "AND checkpoint_id = ?", (thread_id, edit_checkpoint_id)).fetchone() is not None):
            saved["heads"].append(["", edit_checkpoint_id])
        for namespace, identity in saved["heads"]:
            for row in source.execute(
                    "SELECT rowid, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value "
                    "FROM writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? "
                    "ORDER BY rowid", (thread_id, namespace, identity)):
                # Keep SDK-serialized BLOB bytes opaque, including null values and
                # task_path/idx. No serializer imports or checkpoint deserialization.
                saved["writes"].append([*row[:-1], None if row[-1] is None else row[-1].hex()])
    return saved


def _restore_checkpoint_rows(directory, saved):
    """Idempotent redo: one durable transaction, with SDK connections closed."""
    import sqlite3

    thread_id, heads, writes = saved["thread_id"], saved["heads"], saved["writes"]
    require(isinstance(thread_id, str) and isinstance(heads, list) and isinstance(writes, list))
    require(all(isinstance(head, list) and len(head) == 2 and
                all(isinstance(value, str) for value in head) for head in heads))
    require(not heads or (heads[0][0] == "" and all(identity for _, identity in heads)))
    database = directory / _ROLLBACK_FILES[0]
    if not database.exists():
        require(not heads and not writes)
        return  # Registration-window cancellation must not create a thread.
    with closing(sqlite3.connect(database)) as connection:
        # Never unlink WAL/hot-journal files. SQLite recovers and commits them;
        # FULL also makes a WAL commit durable before markers are restored.
        connection.execute("PRAGMA synchronous=FULL")
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            tables = {name for (name,) in connection.execute(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('checkpoints', 'writes')")}
            if not tables:
                require(not heads and not writes)
                return
            require(tables == {"checkpoints", "writes"})
            frontier = max((identity for _, identity in heads), default=None)
            # uuid6 IDs sort in creation order. This includes every new descendant
            # namespace, not just root checkpoints or tasks which wrote a result.
            for table in ("writes", "checkpoints"):
                if frontier is None:
                    connection.execute(f"DELETE FROM {table} WHERE thread_id = ?", (thread_id,))
                else:
                    connection.execute(f"DELETE FROM {table} WHERE thread_id = ? AND checkpoint_id > ?",
                                       (thread_id, frontier))
            for namespace, identity in heads:
                connection.execute(
                    "DELETE FROM writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
                    (thread_id, namespace, identity))
            connection.executemany(
                "INSERT INTO writes (rowid, thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, "
                "idx, channel, type, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ((row[0], thread_id, *row[1:-1], None if row[-1] is None else bytes.fromhex(row[-1]))
                 for row in writes))


def _complete_checkpoint_restore(root, backup, manifest, *, inject_fault=False):
    directory = _checkpoint_scope(root, manifest["parts"])
    present = manifest["files"]
    require(isinstance(present, list) and all(name in _ROLLBACK_FILES for name in present)
            and len(set(present)) == len(present))
    for name in present:
        require((backup / name).is_file() and not (backup / name).is_symlink())

    def after_database():
        if inject_fault and os.environ.get("OMEGA_BRIDGE_TEST_ROLLBACK_FAULT") == "after-database":
            if directory.is_dir():
                _sync_checkpoint_path(directory)
            os._exit(86)  # Test-only death after DB commit, before marker restoration.

    # The owner has closed the SDK/event loop; recovery runs before new admission.
    if "checkpoint" in manifest:
        require(_ROLLBACK_FILES[0] not in present)
        saved = manifest["checkpoint"]
        require(hashlib.sha256(saved["thread_id"].encode("utf-8")).hexdigest() == manifest["parts"][3])
        if saved.get("backend") == "postgres":
            # A Postgres journal is redone only against the Postgres deployment that wrote it.
            from omega_bridge import persistence
            require(persistence.active_target() is not None)
            persistence.restore_rows(persistence.active_target(), persistence.active_deployment(), saved)
        else:
            _restore_checkpoint_rows(directory, saved)
        after_database()
        names = _ROLLBACK_FILES[1:]
    else:
        # Finish intents left by the old whole-database format after an upgrade.
        # New captures never create such a database copy.
        names = _ROLLBACK_FILES
        for name in _ROLLBACK_SIDECARS:
            (directory / name).unlink(missing_ok=True)
    for name in names:
        if name in present:
            # Keep immutable originals until ALL files settle: replaying this
            # journal after a second crash must not mistake moved backups for absence.
            staging = backup / "restoring"
            require(not staging.is_symlink())
            shutil.copyfile(backup / name, staging)
            _sync_checkpoint_path(staging)
            os.replace(staging, directory / name)
        else:
            (directory / name).unlink(missing_ok=True)
        if name == _ROLLBACK_FILES[0]:
            after_database()
    if directory.is_dir():
        _sync_checkpoint_path(directory)
    # Commit before deleting any backup. A crash during cleanup is now harmless.
    (backup / "restore-intent").unlink()
    _sync_checkpoint_path(backup)


def recover_checkpoint_rollbacks(root, parts=None):
    """Before serving, recover intents and reap orphan backups; scoped calls need a reservation."""
    prefix = ".rollback-" if parts is None else f".rollback-{parts[1]}-{parts[3]}-"
    for backup in root.glob(prefix + "*"):
        require(backup.is_dir() and not backup.is_symlink())
        intent = backup / "restore-intent"
        require(not intent.is_symlink())
        if intent.exists():
            manifest_path = backup / "snapshot.json"
            require(intent.is_file() and manifest_path.is_file() and not manifest_path.is_symlink())
            manifest = json.loads(manifest_path.read_text())
            require(isinstance(manifest, dict) and set(manifest) in
                    ({"parts", "files"}, {"parts", "files", "checkpoint"}))
            saved_parts = manifest["parts"]
            _checkpoint_scope(root, saved_parts)
            require(backup.name.startswith(f".rollback-{saved_parts[1]}-{saved_parts[3]}-")
                    and (parts is None or tuple(saved_parts) == tuple(parts)))
            _complete_checkpoint_restore(root, backup, manifest)
        elif parts is not None:
            continue  # Another live snapshot without an intent must never be reaped.
        shutil.rmtree(backup)
        _sync_checkpoint_path(root)


@contextmanager
def checkpoint_rollback(body, root, *, checkpoint_id=None, edit_checkpoint_id=None):
    """Capture a reserved head/write frontier; restoration has a durable redo intent.

    Capture size depends on current pending writes/markers, not checkpoint history.
    Keep the reservation and close SDK/event-loop resources before restore. Entry
    stores and external node effects are not undone. One process owns DATA_ROOT.
    """
    parts = state_parts(body)
    directory = _checkpoint_scope(root, parts)
    recover_checkpoint_rollbacks(root, parts)
    backup = Path(mkdtemp(prefix=f".rollback-{parts[1]}-{parts[3]}-", dir=root))
    intent = backup / "restore-intent"
    try:
        replay_path = directory / "replay-interrupt.json"
        replay = (json.loads(replay_path.read_text()) if body.get("resume") is not None
                  and replay_path.is_file() else None)
        from omega_bridge import persistence
        if persistence.active_target() is None:
            checkpoint = _capture_checkpoint_rows(directory / _ROLLBACK_FILES[0], body["threadId"],
                                                  checkpoint_id=checkpoint_id, replay=replay,
                                                  edit_checkpoint_id=edit_checkpoint_id)
        else:
            checkpoint = persistence.capture_rows(
                persistence.active_target(), persistence.active_deployment(), body["threadId"], entry_id=body["entryId"],
                checkpoint_id=checkpoint_id, replay=replay, edit_checkpoint_id=edit_checkpoint_id)
        for name in _ROLLBACK_FILES[1:]:
            if (directory / name).exists():
                shutil.copyfile(directory / name, backup / name)
        manifest = {"parts": list(parts), "checkpoint": checkpoint,
                    "files": [name for name in _ROLLBACK_FILES[1:] if (backup / name).exists()]}
        (backup / "snapshot.json").write_text(json.dumps(manifest))

        def restore():
            _checkpoint_scope(root, parts)
            # Persist the complete source and intent BEFORE touching live files.
            for name in (*manifest["files"], "snapshot.json"):
                _sync_checkpoint_path(backup / name)
            with intent.open("xb") as signal:
                signal.flush()
                os.fsync(signal.fileno())
            _sync_checkpoint_path(backup)
            _sync_checkpoint_path(root)
            _complete_checkpoint_restore(root, backup, manifest, inject_fault=True)

        yield restore
    finally:
        # An exception during settlement must keep its redo journal for the next
        # reserved operation/startup, not silently discard half-restored markers.
        if not intent.exists():
            shutil.rmtree(backup)


def copy_thread(entry, adapter, agent, source_id, target_id, root, checkpoint_id=None):
    source_parts = state_parts({"entryId": entry["id"], "threadId": source_id})
    target_parts = state_parts({"entryId": entry["id"], "threadId": target_id})
    recover_checkpoint_rollbacks(root, target_parts)
    with thread_scope(root, source_parts) as parent:
        if parent is None:
            raise ThreadCopySourceEmpty()
        source, target = root.joinpath(*source_parts), root.joinpath(*target_parts)
        if not os.path.lexists(source):
            raise ThreadCopySourceEmpty()
        require(source.is_dir())
        # Both hashed leaves share this checked parent; own only a fresh target.
        os.mkdir(target_parts[-1], mode=0o700, dir_fd=parent)
        try:
            fork = {} if checkpoint_id is None else {"checkpoint_id": checkpoint_id}
            require(adapter.copy_thread(agent, source_thread_id=source_id, target_thread_id=target_id,
                                        source_data_dir=str(source), target_data_dir=str(target),
                                        entry_id=entry["id"], **fork) is None)
        except BaseException:
            try:
                os.rmdir(target_parts[-1], dir_fd=parent)  # Never delete competing contents.
            except OSError:
                pass
            raise


async def forget_thread(entry, adapter, agent, thread_id, root):
    from omega_bridge import persistence
    if persistence.active_target() is not None:
        # Same reservation as SQLite (the caller holds FORGETTING); the rows are this thread's, in the deployment schema.
        # They go first: a failed delete leaves the thread directory and its pause markers for the retry.
        await persistence.forget_thread_rows(persistence.active_target(), persistence.active_deployment(), thread_id,
                                             entry["id"])
    # A kept stateless pause is named by its run id and lives in the run's own directory: same erase, same hook,
    # but only when such a directory exists (the thread pass above runs the hook for missing state, as before).
    for kept, parts in ((False, state_parts({"entryId": entry["id"], "threadId": thread_id})),
                        (True, state_parts({"entryId": entry["id"], "threadId": None, "runId": thread_id}))):
        if kept and not root.joinpath(*parts).exists():
            continue
        with thread_scope(root, parts):
            pass
        hook = getattr(adapter, "forget", None)
        if hook is not None:
            require(await hook(agent, thread_id, str(root.joinpath(*parts))) is None)
        with thread_scope(root, parts) as parent:
            if parent is not None:
                try:
                    shutil.rmtree(parts[-1], dir_fd=parent)
                except FileNotFoundError:
                    pass


async def erase_deployment(root):
    """Erase the whole Postgres deployment: its schema (every checkpoint and Store row) and the bridge's own markers.

    The caller holds the deployment-wide reservation (no run, copy, rollback or forget in flight). Only the schema
    persistence.schema_name(deployment) names is dropped; the data root itself stays.
    """
    from omega_bridge import persistence
    target = persistence.active_target()
    require(target is not None and str(root) == persistence.active_deployment())
    recover_checkpoint_rollbacks(root)  # settle journals first: they would otherwise redo rows into a dropped schema
    await persistence.erase(target, persistence.active_deployment())
    adapters = root / "adapters"
    if adapters.is_symlink():
        raise UnsafeThreadPath("Unsafe adapter state")
    if adapters.is_dir():
        shutil.rmtree(adapters)


def validate_frame(frame):
    require(isinstance(frame, dict))
    json_value(frame)
    kind = frame["kind"]
    if kind == "message":
        require(isinstance(frame["text"], str))
        if "namespace" in frame:
            namespace = frame["namespace"]
            require(isinstance(namespace, list) and all(
                isinstance(part, str) and bool(part) and "|" not in part for part in namespace)
                and valid_checkpoint_namespace("|".join(namespace)))
    elif kind == "update":
        require(entry_name(frame["node"]) and "data" in frame)
    elif kind == "custom":
        require(isinstance(frame["name"], str) and bool(frame["name"].strip()) and
                len(frame["name"]) <= 120 and "data" in frame)
    elif kind == "native":
        # One part of LangGraph's own stream: its mode, its namespace (the SDK's, verbatim) and its payload.
        mode, namespace = frame["mode"], frame["ns"]
        require(set(frame) <= {"kind", "mode", "ns", "data", "text"} and "data" in frame
                and mode in ("values", "updates", "messages", "custom", "debug")
                and isinstance(namespace, list) and all(
                    isinstance(part, str) and bool(part) and "|" not in part for part in namespace)
                and (not namespace or valid_checkpoint_namespace("|".join(namespace))))
        if mode == "messages":
            data = frame["data"]
            require(isinstance(frame["text"], str) and isinstance(data, list) and len(data) == 2
                    and all(isinstance(item, dict) for item in data))
        elif mode == "debug":
            data = frame["data"]
            require("text" not in frame and isinstance(data, dict) and set(data) == {"type", "step", "timestamp", "payload"}
                    and data["type"] in ("checkpoint", "task", "task_result") and isinstance(data["payload"], dict))
        else:
            require("text" not in frame)
    elif kind == "interrupt":
        require("value" in frame)
        if "pause" in frame:
            # A marked pause names its shape; interrupt entries always carry their ids.
            pause, value = frame["pause"], frame["value"]
            if pause == "breakpoint":
                require(isinstance(value, dict) and set(value) == {"breakpoint", "node"}
                        and value["breakpoint"] in ("before", "after") and isinstance(value["node"], str) and bool(value["node"]))
            else:
                require(pause in ("interrupt", "interrupts") and isinstance(value, list)
                        and (len(value) == 1 if pause == "interrupt" else len(value) >= 2)
                        and all(isinstance(item, dict) and set(item) == {"id", "value"}
                                and isinstance(item["id"], str) and bool(item["id"]) for item in value)
                        and len({item["id"] for item in value}) == len(value))
    elif kind == "final":
        require("output" in frame)
    elif kind == "checkpoint":
        # One root SDK checkpoint the run persisted: its ID and next nodes, nothing else (row 23 durable identity).
        identity, nodes = frame["checkpointId"], frame["next"]
        require(set(frame) == {"kind", "checkpointId", "next"} and isinstance(identity, str)
                and re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", identity) and isinstance(nodes, list)
                and all(isinstance(node, str) and 0 < len(node) <= 200 and node.isprintable() for node in nodes))
    elif kind == "task":
        # Live task status: structure only (names, ids, a tick, a status); never a task's input or result.
        require(set(frame) <= {"kind", "ns", "phase", "id", "name", "step", "index", "status", "wrote", "cached", "error"}
                and isinstance(frame["ns"], list) and len(frame["ns"]) <= 8
                and all(isinstance(part, str) and bool(part) and "|" not in part for part in frame["ns"])
                and frame["phase"] in ("start", "result")
                and all(isinstance(frame[key], str) and 0 < len(frame[key]) <= 128 and frame[key].isprintable() for key in ("id", "name"))
                and ":" not in frame["name"] and "|" not in frame["name"]
                and type(frame["step"]) is int and frame["step"] >= 0)
        if frame["phase"] == "start":
            require(set(frame) <= {"kind", "ns", "phase", "id", "name", "step", "index"}
                    and type(frame.get("index", 0)) is int and frame.get("index", 0) >= 0)
        else:
            require(set(frame) <= {"kind", "ns", "phase", "id", "name", "step", "status", "wrote", "cached", "error"}
                    and frame["status"] in ("succeeded", "failed", "waiting", "cancelled") and isinstance(frame["wrote"], bool)
                    and frame.get("cached", True) is True
                    and ("error" not in frame or (frame["status"] == "failed" and isinstance(frame["error"], str)
                                                  and len(frame["error"]) <= 240 and frame["error"].isprintable())))
    elif kind == "error":
        require(isinstance(frame["message"], str) and bool(frame["message"].strip()) and
                len(frame["message"]) <= 300 and frame["message"].isprintable())
        require(frame["code"] is None or isinstance(frame["code"], str))
    else:
        raise ValueError("Invalid adapter event")
    return kind, {key: value for key, value in frame.items() if key != "kind"}
