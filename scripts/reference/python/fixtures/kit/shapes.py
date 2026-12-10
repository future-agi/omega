from __future__ import annotations

from typing import Protocol


class ShapeError(ValueError):
    """Raised for impossible shapes."""


class Shape(Protocol):
    """Anything with an area."""

    def area(self) -> float: ...


class Circle:
    """A circle.

    Args:
        radius: Distance from the centre.
    """

    sides: int = 0

    def __init__(self, radius: float, *, unit: str = "m") -> None:
        self.radius = radius

    @property
    def diameter(self) -> float:
        """Twice the radius."""
        return self.radius * 2

    @classmethod
    def unit_circle(cls) -> "Circle":
        """A circle of radius one."""
        return cls(1.0)

    @staticmethod
    def pi() -> float:
        """Pi."""
        return 3.14159

    def _hidden(self) -> None: ...


class Unit(Circle):
    pass


def area(shape: Shape, /, scale: float = 1.0, *extra: int, **options: str) -> float:
    """Area of a shape.

    Args:
        shape: The shape.
        scale: A multiplier.

    Returns:
        The area.

    Raises:
        ShapeError: When the shape is impossible.
    """
    return 0.0


async def fetch(url: str) -> bytes:
    """Fetch bytes."""
    return b""
