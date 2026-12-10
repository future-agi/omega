"""Which names of a Python distribution are public, and the one module each lives on.

A name is public when its module lists it in `__all__`, or (no `__all__`) when griffe's own
`is_public` rule says so. Imported names are exports only through `__all__`. One definition can be
exported from several modules; the canonical module is the one with the shortest import path
(fewest dots, then alphabetical) and the rest become `importPaths`.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import griffe


@dataclass
class Export:
    target: object  # the griffe Class / Function / Attribute that holds the definition
    sites: list[tuple[str, str]] = field(default_factory=list)  # (module path, exported name)


def resolve(member):
    """The definition behind a member, or None when it points outside the loaded code (typing, os, ...)."""
    if not member.is_alias:
        return member
    try:
        return member.final_target
    except Exception:  # AliasResolutionError / CyclicAliasError: an external or unresolvable import
        return None


def _walk_modules(root):
    stack = [root]
    while stack:
        module = stack.pop()
        yield module
        for name, member in sorted(module.members.items(), reverse=True):
            if not member.is_alias and member.is_module and not name.startswith("_"):
                stack.append(member)


def _exported(module):
    """Yield (exported name, member) for the public names of one module."""
    names = module.exports
    if names is not None:
        for name in sorted({n if isinstance(n, str) else getattr(n, "name", str(n)) for n in names}):
            member = module.members.get(name)
            if member is not None:
                yield name, member
        return
    for name, member in sorted(module.members.items()):
        if name.startswith("_") or (member.is_alias and not member.is_exported):
            continue
        target = resolve(member)
        if target is None or target.is_module or not member.is_public:
            continue
        yield name, member


def discover(root, diagnostics: list[dict], mode: str = "all"):
    """Return ({definition path: Export}, [modules]) for one top-level package.

    mode "all": every module contributes its `__all__` (or public definitions). mode "root-all": only the root
    package's `__all__` is the API, rather than every importable submodule.
    """
    exports: dict[str, Export] = {}
    modules = []
    for module in sorted(_walk_modules(root), key=lambda m: m.path):
        modules.append(module)
        if mode == "root-all" and module is not root:
            continue  # the root's __all__ is the whole public API; other modules only hold definitions
        for name, member in _exported(module):
            target = resolve(member)
            if target is None:
                if module.exports is not None:  # listed in __all__ but not loadable: report, never guess
                    diagnostics.append({"code": "unresolved-export", "message": f"{module.path}.{name} points outside the loaded code", "path": module.path})
                continue
            if target.is_module or target.kind.value not in ("class", "function", "attribute"):
                continue
            key = target.path
            exports.setdefault(key, Export(target=target)).sites.append((module.path, name))
    return exports, modules


def canonical_site(export: Export) -> tuple[str, str]:
    return sorted(export.sites, key=lambda s: (s[0].count("."), s[0], s[1]))[0]
