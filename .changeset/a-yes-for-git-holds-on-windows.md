---
"@omega/cli": patch
---

Fixed: on Windows the card of a git command that loses nothing, such as `git add` or `git commit`, now offers the same answer for the chat as on macOS and Linux, and the answer holds. A push, a switch to another branch and everything that can lose work still ask each time.
