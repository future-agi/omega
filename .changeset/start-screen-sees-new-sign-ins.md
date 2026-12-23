---
"@omega/cli": patch
---

Added: the first screen of a new `omega chat` notices a sign-in that is finished in another window, for example with `codex login`, `claude` or `omega login`, without a restart. While that screen or the login menu over it is open, Omega looks every two seconds whether the sign-in files are there or changed; it does not open the files of other tools. A sign-in of another tool is added below the rows on screen. With the login menu open, a line says that Esc shows it. When the first row changes, an Enter pressed in the same moment does nothing. A running chat is not affected.
