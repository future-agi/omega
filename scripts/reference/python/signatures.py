"""Render griffe functions and classes into model Signature / Parameter / TypeText objects."""
from __future__ import annotations

from refmodel import TypeBuilder, doc_of, docstring_parts, type_text

SKIP_FIRST = {"self", "cls"}


def _param_kind(kind: str) -> dict:
    return {
        "positional-only": {"positionalOnly": True},
        "keyword-only": {"keywordOnly": True},
        "variadic positional": {"rest": True},
        "variadic keyword": {"rest": True},
    }.get(kind, {})


def parameters(function, resolve, docs: dict, drop_first: bool) -> list[dict]:
    out = []
    for index, param in enumerate(function.parameters):
        if drop_first and index == 0 and param.name in SKIP_FIRST:
            continue
        item: dict = {"name": param.name}
        text = type_text(param.annotation, resolve)
        if text:
            item["type"] = text
        variadic = param.kind.value.startswith("variadic")
        if param.default is not None and not variadic:  # griffe reports () / {} for *args / **kwargs
            item["default"] = str(param.default)
            item["optional"] = True
        item.update(_param_kind(param.kind.value))
        if param.kind.value.startswith("variadic"):
            item["name"] = ("**" if "keyword" in param.kind.value else "*") + param.name
            item["optional"] = True
        description = docs.get(param.name, "")
        if description:
            item["doc"] = doc_of(description)
        out.append(item)
    return out


def render_signature(name: str, function, params_model: list[dict], resolve, is_async: bool, with_returns: bool = True) -> dict:
    """`name(a, /, b, *, c: T = d) -> R`, with the type names linkable."""
    builder = TypeBuilder(resolve)
    builder.add(("async " if is_async else "") + name + "(")
    parts = list(function.parameters)
    shown = [p for p in parts if any(m["name"].lstrip("*") == p.name for m in params_model)]
    saw_star = False
    wrote = 0
    for index, param in enumerate(shown):
        kind = param.kind.value
        if wrote:
            builder.add(", ")
        if kind == "keyword-only" and not saw_star and not any(p.kind.value == "variadic positional" for p in shown):
            builder.add("*, ")
            saw_star = True
        if kind == "variadic positional":
            saw_star = True
        prefix = "*" if kind == "variadic positional" else "**" if kind == "variadic keyword" else ""
        builder.add(prefix + param.name)
        if param.annotation is not None:
            builder.add(": ").add_expr(param.annotation)
        if param.default is not None and not kind.startswith("variadic"):
            builder.add(" = " if param.annotation is not None else "=").add(str(param.default))
        wrote += 1
        nxt = shown[index + 1] if index + 1 < len(shown) else None
        if kind == "positional-only" and (nxt is None or nxt.kind.value != "positional-only"):
            builder.add(", /")
    builder.add(")")
    if with_returns and function.returns is not None:
        builder.add(" -> ").add_expr(function.returns)
    return builder.build()


def function_signature(function, name: str, resolve, parser: str, drop_first: bool, with_returns: bool = True) -> tuple[dict, dict | None, str | None]:
    """(Signature, Doc, deprecation message) for a griffe Function."""
    doc, param_docs, returns_text, raises, deprecated = docstring_parts(function.docstring, parser)
    params = parameters(function, resolve, param_docs, drop_first)
    sig: dict = {"text": render_signature(name, function, params, resolve, _is_async(function), with_returns)}
    if params:
        sig["parameters"] = params
    returns: dict = {}
    ret = type_text(function.returns, resolve)
    if ret:
        returns["type"] = ret
    if returns_text:
        returns["doc"] = doc_of(returns_text)
    if returns:
        sig["returns"] = returns
    if raises:
        sig["throws"] = [
            {k: v for k, v in (("type", {"text": t} if t else None), ("doc", doc_of(d))) if v} for t, d in raises
        ]
    if _is_async(function):
        sig["async"] = True
    return sig, doc, deprecated


def _is_async(function) -> bool:
    return "async" in function.labels


def dataclass_parameters(cls, resolve) -> list[dict]:
    """Constructor parameters for a dataclass / pydantic model from its annotated class attributes."""
    out = []
    for name, member in cls.members.items():
        if member.is_alias or member.kind.value != "attribute" or name.startswith("_") or member.annotation is None:
            continue
        if "instance-attribute" not in member.labels and "class-attribute" not in member.labels:
            continue
        ann = str(member.annotation)
        if ann.startswith(("ClassVar", "typing.ClassVar")):
            continue
        item: dict = {"name": name, "type": type_text(member.annotation, resolve)}
        if member.value is not None:
            item["default"] = str(member.value)
            item["optional"] = True
        out.append(item)
    return out


def class_signature_text(name: str, params: list[dict]) -> dict:
    """Printed constructor signature built from already-rendered parameter models (types keep their refs)."""
    builder_text = name + "("
    refs = []
    pieces = []
    for p in params:
        piece = p["name"]
        if "type" in p:
            piece += ": "
        pieces.append((piece, p))
    text = builder_text
    for index, (piece, p) in enumerate(pieces):
        if index:
            text += ", "
        text += piece
        if "type" in p:
            offset = len(text)
            text += p["type"]["text"]
            for ref in p["type"].get("refs", []):
                refs.append({**ref, "start": ref["start"] + offset, "end": ref["end"] + offset})
        if "default" in p:
            text += (" = " if "type" in p else "=") + p["default"]
    text += ")"
    out: dict = {"text": text}
    if refs:
        out["refs"] = refs
    return out
