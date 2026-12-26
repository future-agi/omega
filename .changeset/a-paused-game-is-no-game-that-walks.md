---
"@omega/cli": patch
---

Fixed: the look at a game that Omega made could take a figure that no key moves for one that walks. It pressed the only button of a game that runs already, which was "Pause", and took the ring around that button, or a figure that only turns where it stands, for a movement. It leaves such buttons alone now, and a small change counts only when a second press gets the figure further.
