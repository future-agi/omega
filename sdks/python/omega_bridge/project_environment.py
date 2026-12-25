"""What the project set in this process's environment by itself, for example from a .env file. Loaded before any code of the project."""
import os
import re
from urllib.parse import urlsplit

_AT_START = frozenset(os.environ)
# A provider's key, or where it goes. The host looks for the names on its own list among these (provider-settings.ts).
_NAME = re.compile(r"(?!FI_|OMEGA_|PYTHON)[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|URL|BASE|ENDPOINT|HOST|PATH|NAME)")


def set_by_project(name: str) -> bool:
    return name not in _AT_START and bool(os.environ.get(name))


def own_environment() -> dict[str, str | None]:
    """The names, and for an address its host. No other part of a value leaves this process."""
    return {name: _host(os.environ[name]) for name in sorted(os.environ) if _NAME.fullmatch(name) and set_by_project(name)}


def _host(value: str) -> str | None:
    try:
        return urlsplit(value.strip()).hostname if "://" in value else None
    except ValueError:
        return None


def missing(name: str | None) -> dict[str, list[str]]:
    """The part of an entry that names a key without which its model cannot run, when this process does not have it."""
    return {} if name is None or os.environ.get(name) else {"missingEnv": [name]}
