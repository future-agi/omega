---
"@omega/cli": patch
---

Fixed: one Enter on the marked "Yes" is enough at the question about a folder, also one that comes a moment too early. It took a second press. A key that is held down still answers nothing, and Esc takes the answer back until Omega has started. While the question waits for you, its screen is not drawn again every second.
