---
"@omega/cli": patch
---

Fixed: `omega chat --workspace <path>` says in words what is wrong when the name is too long for the system or its links lead in a circle: `it cannot be opened (the name is too long)`. It printed the code `ENAMETOOLONG` or `ELOOP`, and a second line about the memory of that folder. A script still gets its answer, as before.
