---
"@omega/cli": patch
---

Changed: when `omega chat --trust-directory` gets a value it cannot read (`trust`, `maybe`, or two different values), the line on stderr now also says that the value was not used and that the directory keeps the trust it has. The chat goes on as before.
