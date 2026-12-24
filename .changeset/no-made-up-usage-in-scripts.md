---
"@omega/cli": patch
---

Fixed: a script (`omega chat -p`, piped input) no longer gets the line "0 tok in, 0 out" on stdout after an answer from a model server that reports no usage, as some local servers do. As in 1.9.0, the line is there only for usage that the server reported. Upgrade: nothing to do.
