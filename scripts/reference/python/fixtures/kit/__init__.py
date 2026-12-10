"""A fixture package that exercises every kind of Python symbol the extractor handles."""

from .shapes import Circle, Shape, ShapeError, Unit, area, fetch
from .types import Options, Point, Priority

__all__ = ["Circle", "Shape", "ShapeError", "Unit", "area", "fetch", "Options", "Point", "Priority", "LIMIT"]

LIMIT: int = 10
"""Largest size."""
