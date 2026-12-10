class Alpha:
    """The alpha thing."""

    def __init__(self, name: str):
        self.name = name


def make_alpha(name: str) -> Alpha:
    """Build an Alpha."""
    return Alpha(name)
