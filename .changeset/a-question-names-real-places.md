---
"@omega/cli": patch
---

Fixed: a question about a command no longer names a place outside your folder that is none, such as `/h1` out of `</h1>` in a check that Omega wrote. Omega asks as before, and every real place is still named.

Fixed: the name of a file, a folder or an address stands in one line in a question; a line break in it is shown as `\u000a`.
