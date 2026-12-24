---
"@omega/cli": patch
---

Fixed: With the terminal's cursor kept in the input (`/access on`), a window made narrower left old status rows below the input box, and could erase the end of the last answer from the screen. The chat now clears everything from the start of its last frame down before it draws the next one.
