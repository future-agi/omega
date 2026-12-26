---
"@omega/cli": patch
---

Changed: when your code stops while Studio loads an agent of `omega.studio.json`, Studio, `omega dev` and `omega serve` say the kind of the error, the file and the line, and the command that shows you the whole error. The error's own text is not repeated there, because it can hold what your code had read. A missing key is named, with the place to set it. What Omega itself finds wrong in an agent or a workflow is said in full, as before.

Upgrade: if a program of yours reads the reason from `loadError.message` of an entry, it finds the kind and the place there now.
