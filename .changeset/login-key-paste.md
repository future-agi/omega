---
"@omega/cli": patch
---

Fixed: pasting an API key into `omega login` no longer fails for reasons a person can not see. At a terminal a refused or empty key is asked for again, up to three times, and an empty one comes with how to paste in that window. Quotes, a line end before the key, a `NAME=value` line and `Bearer` around the key are left out. A key copied from a page that shows it shortened (`sk-…abcd`) is refused with that reason; before, it was saved as "offline: network unreachable". A key with a line end before it was shown on the screen; it stays hidden now.
