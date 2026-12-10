"""Small pieces of the reference model that every Python normalizer step shares.

Ids, slugs, hashes, the TypeText builder and docstring-to-Doc conversion. Nothing here imports
the code being documented; griffe reads it statically.
"""
from __future__ import annotations

import hashlib
import re

KIND_ORDER = ["class", "interface", "type", "enum", "function", "variable"]


def sha16(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def pep503(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def first_sentence(text: str) -> str:
    """First sentence of a plain-text paragraph, whitespace collapsed (search excerpt, lists)."""
    flat = " ".join(text.split())
    match = re.match(r"(.+?[.!?])(?:\s|$)", flat)
    return (match.group(1) if match else flat).strip()


class TypeBuilder:
    """Accumulates printed text and the [start, end) spans of type names that can be linked."""

    def __init__(self, resolve):
        self.text = ""
        self.refs: list[dict] = []
        self._resolve = resolve

    def add(self, piece: str) -> "TypeBuilder":
        self.text += piece
        return self

    def add_expr(self, expr) -> "TypeBuilder":
        if expr is None:
            return self
        if isinstance(expr, str):
            return self.add(expr)
        for part in expr.iterate(flat=True):
            if isinstance(part, str):
                self.text += part
                continue
            start = len(self.text)
            name = str(getattr(part, "name", part))
            self.text += name
            ref = self._resolve(getattr(part, "canonical_path", None), name)
            if ref is not None:
                self.refs.append({"start": start, "end": len(self.text), **ref})
        return self

    def build(self) -> dict:
        out: dict = {"text": self.text}
        if self.refs:
            out["refs"] = self.refs
        return out


def type_text(expr, resolve) -> dict | None:
    if expr is None:
        return None
    return TypeBuilder(resolve).add_expr(expr).build()


def _section_markdown(section, kind: str) -> str:
    value = section.value
    if kind == "text":
        return value.strip()
    if kind == "admonition":
        title = getattr(value, "annotation", None) or section.title or "Note"
        body = (value.description or "").strip().replace("\n", "\n> ")
        return f"> **{str(title).strip().rstrip(':')}**\n> {body}"
    if kind == "examples":
        parts = []
        for item_kind, text in value:
            parts.append(f"```python\n{text.strip()}\n```" if item_kind.value == "examples" else text.strip())
        return "\n\n".join(p for p in parts if p)
    if kind in ("attributes", "other parameters", "receives", "yields", "warns"):
        lines = []
        for item in value:
            ann = f" ({item.annotation})" if getattr(item, "annotation", None) else ""
            desc = (item.description or "").strip().replace("\n", " ")
            lines.append(f"- `{item.name}`{ann}: {desc}" if getattr(item, "name", "") else f"- {desc}")
        return ("**" + (section.title or kind.title()) + "**\n\n" + "\n".join(lines)) if lines else ""
    return ""


def docstring_parts(docstring, parser: str, parent=None):
    """Parse a griffe Docstring into (Doc | None, params{name: text}, returns text, raises[(type, text)], deprecated)."""
    if docstring is None or not docstring.value.strip():
        return None, {}, "", [], None
    sections = docstring.parse(parser)  # sections only; parser warnings are not part of the model
    body, params, returns, raises, deprecated = [], {}, "", [], None
    for section in sections:
        kind = section.kind.value
        if kind == "parameters":
            for item in section.value:
                params[item.name] = (item.description or "").strip()
        elif kind == "returns":
            returns = " ".join((i.description or "").strip() for i in section.value).strip()
        elif kind == "raises":
            raises.extend((str(i.annotation) if i.annotation else "", (i.description or "").strip()) for i in section.value)
        elif kind == "deprecated":
            deprecated = (section.value.description or "").strip()
        else:
            rendered = _section_markdown(section, kind)
            if rendered:
                body.append(rendered)
    markdown = "\n\n".join(body).strip()
    summary = first_sentence(markdown.split("\n\n")[0]) if markdown else ""
    doc: dict = {}
    if summary:
        doc["summary"] = summary
    if markdown:
        doc["markdown"] = markdown
    return (doc or None), params, returns, raises, deprecated


def doc_of(markdown: str) -> dict | None:
    markdown = markdown.strip()
    if not markdown:
        return None
    return {"summary": first_sentence(markdown), "markdown": markdown}


def hashes(signatures: list[dict] | None, doc: dict | None) -> dict:
    sig = "\n".join(s["text"]["text"] for s in (signatures or []))
    return {"signature": sha16(sig), "doc": sha16(" ".join(((doc or {}).get("markdown") or "").split()))}
