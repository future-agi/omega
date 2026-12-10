"""Class members for a Python symbol page: methods, properties, attributes, fields, constructor."""
from __future__ import annotations

from refmodel import docstring_parts, type_text
from signatures import function_signature
from surface import resolve as resolve_member

KEPT_DUNDERS = {"__init__": "constructor", "__call__": "method", "__enter__": "method", "__exit__": "method",
                "__aenter__": "method", "__aexit__": "method"}


def _decorator_names(member) -> set[str]:
    out = set()
    for d in getattr(member, "decorators", ()):
        text = str(d.value).split("(")[0]
        out.add(text.rsplit(".", 1)[-1])
    return out


def _deprecation(decorators: set[str], member, from_doc: str | None):
    if from_doc is not None:
        return {"message": from_doc} if from_doc else {}
    if "deprecated" in decorators:
        for d in member.decorators:
            if str(d.value).startswith(("deprecated", "warnings.deprecated", "typing_extensions.deprecated")):
                args = str(d.value)[str(d.value).find("(") + 1 : -1].strip().strip("\"'")
                return {"message": args} if args and not args.startswith(("category", "stacklevel")) else {}
        return {}
    return None


def member_kind(member, cls_is_dataclass: bool) -> str | None:
    if member.is_alias:
        return None
    kind = member.kind.value
    if kind == "attribute":
        if "property" in member.labels:  # griffe 2 models @property as an Attribute with a "property" label
            return "property"
        return "field" if cls_is_dataclass else "attribute"
    if kind != "function":
        return None
    decorators = _decorator_names(member)
    if "property" in member.labels or "property" in decorators or "cached_property" in decorators:
        return "property"
    if "staticmethod" in decorators or "staticmethod" in member.labels:
        return "staticmethod"
    if "classmethod" in decorators or "classmethod" in member.labels:
        return "classmethod"
    return KEPT_DUNDERS.get(member.name, "method")


def build_members(cls, cls_id, symbols_by_path, resolve, parser, is_dataclass, source_ref, diagnostics) -> list[dict]:
    anchors: dict[str, int] = {}
    out: list[dict] = []
    own = dict(cls.members)
    inherited = {}
    try:
        inherited = {n: m for n, m in cls.inherited_members.items() if n not in own}
    except Exception:  # bases outside the loaded code
        pass
    skipped_bases = set()
    for origin, members in (("own", own), ("inherited", inherited)):
        for name, member in sorted(members.items(), key=lambda kv: kv[1].lineno or 0) if origin == "own" else sorted(members.items()):
            if name.startswith("_") and name not in KEPT_DUNDERS:
                continue
            target = resolve_member(member)
            if target is None:
                continue
            kind = member_kind(target, is_dataclass)
            if kind is None:
                continue
            inherited_from = None
            if origin == "inherited":
                declaring = target.parent.path if target.parent is not None else None
                inherited_from = symbols_by_path.get(declaring)
                if inherited_from is None:
                    skipped_bases.add(declaring)
                    continue
            anchor = name if kind not in ("staticmethod", "classmethod") else f"static-{name}" if kind == "staticmethod" else name
            anchors[anchor] = anchors.get(anchor, 0) + 1
            if anchors[anchor] > 1:
                anchor = f"{anchor}-{anchors[anchor]}"
            item: dict = {"name": name, "kind": kind, "anchor": anchor, "visibility": "public"}
            if inherited_from:
                # A stub: the renderer links to the declaring symbol's page instead of repeating its signature and doc.
                item["inheritedFrom"] = inherited_from
                out.append(item)
                continue
            if kind == "staticmethod":
                item["static"] = True
            decorators = _decorator_names(target)
            if target.kind.value == "function":
                sig, doc, deprecated = function_signature(target, name, resolve, parser, drop_first=kind != "staticmethod")
                item["signatures"] = [sig]
                if kind == "property":
                    ret = sig.get("returns", {}).get("type")
                    if ret:
                        item["type"] = ret
                    item["readonly"] = not any(str(d.value).endswith(".setter") for d in target.decorators)
            else:
                doc = docstring_parts(target.docstring, parser)[0]
                deprecated = None
                if target.annotation is not None:
                    item["type"] = type_text(target.annotation, resolve)
                if kind == "property":
                    item["readonly"] = getattr(target, "setter", None) is None
                elif target.value is not None:
                    item["default"] = str(target.value)
                    item["optional"] = True
            if doc:
                item["doc"] = doc
            dep = _deprecation(decorators, target, deprecated)
            if dep is not None:
                item["deprecated"] = dep
            if inherited_from:
                item["inheritedFrom"] = inherited_from
            if target.lineno and target.filepath is not None:
                ref = source_ref(target)
                if ref:
                    item["source"] = ref
            out.append(item)
    for declaring in sorted(d for d in skipped_bases if d):
        diagnostics.append({"code": "inherited-from-unexported-base", "message": f"members inherited from {declaring} are not listed (the base class is not part of the public API)", "symbol": cls_id})
    return out
