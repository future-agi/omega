---
"@omega/cli": patch
---

Fixed: when a command does not know a provider, backend or vendor name, the message now shows the name you gave, for example `Unsupported vendor 'cliproxy'.` or `no backend named "cliproxy"`. Before, it showed the name only when it was close to a known one, and otherwise said `the vendor name given (not shown)`, so a typo in a script was hard to find. A value that looks like a key, or that is a key Omega has saved or finds in its environment, is still not shown, and `omega code-worker` still shows no name. Exit codes are the same.
