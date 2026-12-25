---
"@omega/cli": patch
---

Fixed: in a source checkout on a detached HEAD, `omega update` now also says, on standard error, to switch to a branch first. The `git branch --set-upstream-to` it names fails there.
