---
"@omega/cli": patch
---

Fixed: `omega update` and the automatic update never replace Omega with an older version. When npm's own settings hold
back new versions (`min-release-age` or `before`), npm can offer an older Omega than the installed one. Omega then keeps
the installed version, says why, and when to try again. `omega update rollback --yes` still goes back to the version
before an update.
