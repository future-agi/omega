---
"@omega/cli": patch
---

Fixed: a script (`omega chat -p`, piped input) again gets the same text on stdout as in 1.9.0 when Omega may not use the memory of a folder that is not trusted. The lines "not saved to project memory: the memory file is held" and "not saved to session memory" go to stderr there, and so does the line that the list of plugins cannot be read. The second line now also gives the reason; it said "write failed". A terminal shows them where it did. Upgrade: nothing to do.
