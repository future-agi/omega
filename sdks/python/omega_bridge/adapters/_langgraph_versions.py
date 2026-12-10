"""The LangGraph SDK versions the bridge's native checkpoint features are proven on.

Replay, fork, checkpoint identity, thread copy, state-edit continuation and the runtime-child pause
proof read the SDK's SQLite checkpoint tables directly, so each runs only on versions that a test ran
green. A range is half-open: ``lower <= installed < upper``. Versions compare as integer tuples, never
as strings, and anything that is not a plain dotted release (a pre-release, a local build) is refused.

Tested green (test_langgraph_version_range.py plus the pinned fixture pins):
  langgraph 1.2.22 and 1.2.23; langgraph-checkpoint 4.3.1 and 4.3.2; langgraph-checkpoint-sqlite 3.1.3.
Widen a range only after the same tests ran green on the new version.
"""
import re

RANGES = {
    "langgraph": ((1, 2, 22), (1, 2, 24)),
    "langgraph-checkpoint": ((4, 3, 1), (4, 3, 3)),
    "langgraph-checkpoint-sqlite": ((3, 1, 3), (3, 1, 4)),
}
STORAGE = ("langgraph-checkpoint", "langgraph-checkpoint-sqlite")
# The Postgres backend (persistence.py) runs only when this package is installed in range; the SQLite path never needs it.
POSTGRES_RANGE = {"langgraph-checkpoint-postgres": ((3, 2, 1), (3, 3, 0))}
POSTGRES_STORAGE = ("langgraph-checkpoint", *POSTGRES_RANGE)
_RELEASE = re.compile(r"[0-9]+(\.[0-9]+){2}")


def parse(text):
    """Integer tuple of a three-part release, or None for anything else (fail closed)."""
    if not isinstance(text, str) or _RELEASE.fullmatch(text) is None:
        return None
    return tuple(int(part) for part in text.split("."))


def in_range(name, installed):
    parsed = parse(installed)
    lower, upper = RANGES[name] if name in RANGES else POSTGRES_RANGE[name]
    return parsed is not None and lower <= parsed < upper


def supported(names):
    """True when every named package is installed inside its tested range."""
    from importlib.metadata import PackageNotFoundError, version

    try:
        return all(in_range(name, version(name)) for name in names)
    except PackageNotFoundError:
        return False


def storage_supported():
    """The checkpoint packages whose SQLite layout the bridge reads and copies."""
    return supported(STORAGE)


def postgres_storage_supported():
    """The checkpoint packages the Postgres backend was proven on (fixtures/langgraph-python/requirements-postgres.txt)."""
    return supported(POSTGRES_STORAGE)


def graph_supported():
    """Storage plus the langgraph release the update/stream contract was proven on."""
    return supported((*RANGES,))
