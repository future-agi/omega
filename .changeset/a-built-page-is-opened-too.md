---
"@omega/cli": patch
---

Fixed: Omega did not open a page that has to be built first, with Vite for example, and could call a game playable that nobody had tried. When Omega made the project in this chat, it now opens the page that the build wrote (`dist`, `build` or `out`) the way it opens any page it made, also after a later message such as "go on". It starts no build for that. When there is no built page, or one older than the last change, the answer says that the page was not opened, and why. A page that loads code from the internet is opened but cannot be judged; the answer now says so once in a chat, and the row no longer reads like a success. In a game that runs already it no longer presses the button that pauses it, and when the keys change only a small part of the picture it says that it cannot tell whether something moves.
