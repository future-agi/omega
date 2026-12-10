"""Turn one loaded Python distribution into a reference-model shard (schema v1)."""
from __future__ import annotations

import re
import tomllib
from pathlib import Path

import griffe

from members import _decorator_names, _deprecation, build_members
from refmodel import KIND_ORDER, doc_of, docstring_parts, first_sentence, hashes, pep503, type_text
from signatures import class_signature_text, dataclass_parameters, function_signature, parameters
from surface import canonical_site, discover

BUILTINS = set(dir(__builtins__)) if isinstance(__builtins__, dict) is False else set(__builtins__)
EXC_BASES = re.compile(r"(^|\.)(Base)?Exception$|Error$|Warning$")


def class_kind(cls) -> str:
    bases = [str(b).split("[")[0].rsplit(".", 1)[-1] for b in cls.bases]
    decorators = {d for d in _decorator_names(cls)}
    if "TypedDict" in bases:
        return "typed-dict"
    if "Protocol" in bases:
        return "protocol"
    if "BaseModel" in bases:
        return "pydantic-model"
    if any(b in ("Enum", "IntEnum", "StrEnum", "Flag", "IntFlag") for b in bases):
        return "enum"
    if "dataclass" in decorators:
        return "dataclass"
    if any(EXC_BASES.search(b) for b in bases):
        return "exception"
    return "class"


def read_distribution(_unused, config: dict) -> dict:
    """name/version/summary from the distribution's pyproject.toml when `pyproject` is configured."""
    path = config.get("pyproject")
    if not path:
        return {}
    data = tomllib.loads((Path(config["_repoRoot"]) / path).read_text(encoding="utf-8"))
    project = data.get("project") or data.get("tool", {}).get("poetry") or {}
    return {"name": project.get("name"), "version": project.get("version"), "description": project.get("description")}


def module_slug(path: str) -> str:
    parts = path.split(".")[1:]
    return "/".join(parts) if parts else "index"


def compute_slugs(entries: list[dict], module_slugs: set[str]) -> None:
    """Fill entry['slug']: the name, or name-<kind> on a case-insensitive clash in the module or with a module route segment."""
    by_module: dict[str, list[dict]] = {}
    for entry in entries:
        by_module.setdefault(entry["module"], []).append(entry)
    for module, group in by_module.items():
        prefix = module + "/" if module != "index" else ""
        children = {s[len(prefix):].split("/")[0].lower() for s in module_slugs if s.startswith(prefix) and s != module}
        group.sort(key=lambda e: (KIND_ORDER.index(e["order"]) if e["order"] in KIND_ORDER else 9, e["name"]))
        taken = set(children)
        for entry in group:
            slug = entry["name"]
            if slug.lower() in taken:
                slug = f"{entry['name']}-{entry['kind_slug']}"
                n = 2
                while slug.lower() in taken:
                    slug = f"{entry['name']}-{entry['kind_slug']}-{n}"
                    n += 1
            taken.add(slug.lower())
            entry["slug"] = slug


def build_shard(config: dict) -> dict:
    repo_root = Path(config["_repoRoot"])
    search_path = (repo_root / config["searchPath"]).resolve()
    diagnostics: list[dict] = []
    root = griffe.load(config["package"], search_paths=[str(search_path)], allow_inspection=False,
                       docstring_parser=None)
    parser = config.get("docstringStyle", "auto")
    exports, _modules = discover(root, diagnostics, config.get("surface", "all"))
    pkg_slug = config["slug"]
    pkg_id = f"python:{pkg_slug}"

    def rel(obj):
        try:
            return Path(obj.filepath).resolve().relative_to(repo_root.resolve()).as_posix()
        except (ValueError, TypeError):
            try:
                return Path(obj.filepath).resolve().relative_to(search_path).as_posix()
            except (ValueError, TypeError):
                return None

    def source_ref(obj):
        path = rel(obj)
        if not path:
            return None
        out = {"path": path}
        if obj.lineno:
            out["line"] = obj.lineno
        if obj.endlineno:
            out["endLine"] = obj.endlineno
        return out

    entries: list[dict] = []
    for key in sorted(exports):
        export = exports[key]
        module_path, name = canonical_site(export)
        target = export.target
        kind = target.kind.value
        if kind == "class":
            skind = class_kind(target)
        elif kind == "function":
            skind = "function"
        elif kind == "type alias" or (kind == "attribute" and target.annotation is not None and str(target.annotation).endswith("TypeAlias")):
            skind = "type"
        else:
            skind = "attribute"
        order = "class" if kind == "class" else "type" if skind == "type" else "function" if kind == "function" else "variable"
        entries.append({"key": key, "name": name, "module_path": module_path, "module": module_slug(module_path), "kind": skind,
                        "kind_slug": skind if skind != "exception" else "class", "order": order, "export": export, "target": target})

    module_slugs = {e["module"] for e in entries}
    compute_slugs(entries, module_slugs)
    by_path = {e["key"]: f"{pkg_id}/{e['module']}/{e['slug']}" for e in entries}
    # An alias path (re-exported under another module) must resolve to the same symbol id.
    for e in entries:
        for site_module, site_name in e["export"].sites:
            by_path.setdefault(f"{site_module}.{site_name}", by_path[e["key"]])

    def resolve(canonical_path, shown):
        if canonical_path and canonical_path in by_path:
            return {"target": by_path[canonical_path]}
        if canonical_path and "." in canonical_path and shown not in BUILTINS:
            return {"external": {"package": canonical_path.split(".")[0], "name": shown}}
        return None

    symbols = []
    for e in entries:
        target, export = e["target"], e["export"]
        sym_id = by_path[e["key"]]
        sites = sorted(export.sites, key=lambda s: (s[0].count("."), s[0], s[1]))
        sym: dict = {"id": sym_id, "name": e["name"], "slug": e["slug"], "kind": e["kind"], "module": f"{pkg_id}/{e['module']}",
                     "importPaths": [f"from {m} import {n}" for m, n in sites]}
        deprecated = None
        decorators = _decorator_names(target)
        if target.kind.value == "function":
            sig, doc, dep_doc = function_signature(target, e["name"], resolve, parser, drop_first=False)
            sym["signatures"] = [sig]
            deprecated = _deprecation(decorators, target, dep_doc)
        elif target.kind.value == "class":
            doc, _p, _r, _x, dep_doc = docstring_parts(target.docstring, parser)
            deprecated = _deprecation(decorators, target, dep_doc)
            init = target.members.get("__init__")
            if init is not None and init.kind.value == "function":
                sig, _d, _dep = function_signature(init, e["name"], resolve, parser, drop_first=True, with_returns=False)
            else:
                params = dataclass_parameters(target, resolve) if e["kind"] in ("dataclass", "pydantic-model", "typed-dict") else []
                sig = {"text": class_signature_text(e["name"], params)}
                if params:
                    sig["parameters"] = params
            sig.pop("returns", None)
            sym["signatures"] = [sig]
            if target.bases:
                sym["extends"] = [type_text(b, resolve) for b in target.bases]
            sym["members"] = build_members(target, sym_id, by_path, resolve, parser, e["kind"] == "dataclass", source_ref, diagnostics)
        else:
            doc = docstring_parts(target.docstring, parser)[0]
            ann = type_text(target.annotation, resolve) if e["kind"] != "type" else None
            if e["kind"] == "type" and target.value is not None:
                ann = type_text(target.value, resolve) if not isinstance(target.value, str) else {"text": target.value}
            elif ann is None and target.annotation is not None:
                ann = type_text(target.annotation, resolve)
            if ann:
                sym["type"] = ann
        if doc:
            sym["doc"] = doc
        else:
            diagnostics.append({"code": "undocumented", "message": f"{e['name']} has no docstring", "symbol": sym_id})
        if deprecated is not None:
            sym["deprecated"] = deprecated
        ref = source_ref(target)
        if ref:
            sym["source"] = ref
        sym["hashes"] = hashes(sym.get("signatures"), sym.get("doc"))
        if config.get("edition"):
            sym["edition"] = config["edition"]
        symbols.append(sym)
    symbols.sort(key=lambda s: s["id"])

    modules = []
    for module_path in sorted({e["module_path"] for e in entries} | {config["package"]}):
        mod = root if module_path == config["package"] else _find(root, module_path)
        slug = module_slug(module_path)
        item: dict = {"id": f"{pkg_id}/{slug}", "slug": slug, "importPath": module_path}
        doc = docstring_parts(mod.docstring, parser)[0] if mod is not None else None
        if doc:
            item["doc"] = doc
            item["summary"] = doc.get("summary", "")
        count = sum(1 for e in entries if e["module_path"] == module_path)
        item["symbolCount"] = count
        if count or module_path == config["package"]:
            modules.append(item)
    modules.sort(key=lambda m: m["id"])
    return assemble(config, pkg_id, modules, symbols, diagnostics, repo_root, root, parser)


def _find(root, dotted: str):
    obj = root
    for part in dotted.split(".")[1:]:
        obj = obj.members[part]
    return obj


def assemble(config, pkg_id, modules, symbols, diagnostics, repo_root, root, parser) -> dict:
    meta = read_distribution(None, config) if config.get("pyproject") else {}
    package = {
        "id": pkg_id, "language": "python", "name": config.get("name") or meta.get("name") or config["package"],
        "slug": config["slug"], "project": "python",
        "summary": config.get("summary") or first_sentence(meta.get("description") or "") or first_sentence(
            (root.docstring.value if root.docstring else "") or config["package"]),
    }
    for key in ("group", "subgroup", "status", "edition", "install", "docsUrl", "formerSlugs", "registry"):
        if config.get(key) is not None:
            package[key] = config[key]
    if meta.get("version"):
        package["version"] = meta["version"]
    readme = config.get("readme")
    if readme:
        text = (Path(config["_repoRoot"]) / readme).read_text(encoding="utf-8")
        package["readme"] = {"markdown": text.strip(), "summary": first_sentence(text.split("\n\n", 1)[-1])}
    diagnostics.sort(key=lambda d: (d["code"], d.get("symbol", ""), d["message"]))
    return {
        "schemaVersion": 1,
        "source": {"id": config["source"]["id"], "repo": config["source"]["repo"], "commit": config["source"]["commit"],
                   **({"ref": config["source"]["ref"]} if config["source"].get("ref") else {}),
                   "publicSourceLinks": bool(config["source"].get("publicSourceLinks", False)),
                   "generator": {"name": "scripts/reference/python", "version": "1", "tool": f"griffe@{griffe.__version__ if hasattr(griffe, '__version__') else _griffe_version()}"}},
        "package": package,
        "modules": modules,
        "symbols": symbols,
        "diagnostics": diagnostics,
    }


def _griffe_version() -> str:
    from importlib.metadata import version
    return version("griffelib")
