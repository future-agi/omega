"""The LangGraph SDK versions the bridge's native checkpoint features are proven on.

Replay, fork, checkpoint identity, thread copy, state-edit continuation and the runtime-child pause
proof read the SDK's SQLite checkpoint tables directly, so each runs only on versions that a test ran
green. A range is half-open: ``lower <= installed < upper``; a package may have several. Versions compare
as integer tuples, never as strings, and anything that is not a plain dotted release (a pre-release, a
local build) is refused.

Tested green (test_langgraph_version_range.py plus the replay, fork, copy, state-edit and child-pause tests):
  langgraph 1.2.22 to 1.2.25 and 1.3.0 to 1.3.6; langgraph-checkpoint 4.3.1, 4.3.2 and 4.4.0 to 4.4.2;
  langgraph-checkpoint-sqlite 3.1.3 and 3.2.0.
Widen a range only after the same tests ran green on the new version.
"""
import re

RANGES = {
    "langgraph": (((1, 2, 22), (1, 2, 26)), ((1, 3, 0), (1, 3, 7))),
    "langgraph-checkpoint": (((4, 3, 1), (4, 3, 3)), ((4, 4, 0), (4, 4, 3))),
    "langgraph-checkpoint-sqlite": (((3, 1, 3), (3, 1, 4)), ((3, 2, 0), (3, 2, 1))),
}
STORAGE = ("langgraph-checkpoint", "langgraph-checkpoint-sqlite")
# The Postgres backend (persistence.py) runs only when this package is installed in range; the SQLite path never needs it.
POSTGRES_RANGE = {"langgraph-checkpoint-postgres": (((3, 2, 1), (3, 3, 0)),)}
POSTGRES_STORAGE = ("langgraph-checkpoint", *POSTGRES_RANGE)
_RELEASE = re.compile(r"[0-9]+(\.[0-9]+){2}")


def parse(text):
    """Integer tuple of a three-part release, or None for anything else (fail closed)."""
    if not isinstance(text, str) or _RELEASE.fullmatch(text) is None:
        return None
    return tuple(int(part) for part in text.split("."))


def in_range(name, installed):
    parsed = parse(installed)
    ranges = RANGES[name] if name in RANGES else POSTGRES_RANGE[name]
    return parsed is not None and any(lower <= parsed < upper for lower, upper in ranges)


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


# Set at start by _langgraph_try.works: the installed releases are newer than the tested ones and gave every expected answer.
TRIED = False


def worth_trying():
    """True when every package is a tested release or a newer one of the same major version."""
    from importlib.metadata import PackageNotFoundError, version

    for name, ranges in RANGES.items():
        try:
            installed = version(name)
        except PackageNotFoundError:
            return False
        parsed, newest = parse(installed), ranges[-1][1]
        if not in_range(name, installed) and (parsed is None or parsed[0] != newest[0] or parsed < newest):
            return False
    return True


def newest_tested():
    """The newest tested release of each package, as pip requirements."""
    return [f"{name}=={major}.{minor}.{patch - 1}" for name, ranges in RANGES.items()
            for major, minor, patch in [ranges[-1][1]]]


def untested(path=None):
    """What is installed outside the tested releases, as "name version" (or "no name"); empty when all are inside.

    ``path``: the site-packages folders of another Python, whose metadata is read instead of this one's.
    """
    from importlib.metadata import PackageNotFoundError, distributions, version

    found = []
    for name in RANGES:
        try:
            installed = version(name) if path is None else next(iter(distributions(name=name, path=path))).version
        except (PackageNotFoundError, StopIteration):
            found.append("no " + name)
            continue
        if not in_range(name, installed):
            found.append(name + " " + installed)
    return found
