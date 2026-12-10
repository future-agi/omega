from dataclasses import dataclass
from enum import Enum
from typing import TypedDict


@dataclass(frozen=True)
class Point:
    """A point."""

    x: float
    y: float = 0.0


class Priority(Enum):
    """Priorities."""

    LOW = 1


class Options(TypedDict):
    """Options."""

    verbose: bool
