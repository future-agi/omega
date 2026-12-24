---
"@omega/cli": patch
---

Fixed: `/browser profile clear` now lasts. Before, a chat that had used the browser saved the login again when it ended. The clear now also closes that chat's browser, so its next page opens signed out, and a login you make after that is saved as usual. Another chat that had its browser open during the clear does not save it, and says so; run `/browser close` there to start a new one. `/browser profile save` now shows its result in the full screen, and the `/browser` controls also work with `--no-tui`.
