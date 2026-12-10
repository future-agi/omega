"""SYNTHETIC framework identity fixture; not a real framework distribution."""


class NativeAgent:
    def __init__(self, state="replay", interrupts=False):
        self.state = state
        self.interrupts = interrupts
