---
"@omega/cli": patch
---

Fixed: with the Studio key in `OMEGA_STUDIO_TOKEN`, `omega dev` in a terminal no longer prints a link that ends in `[redacted]` and opens nothing. It prints the plain address, says where the key is, and gives the command that prints a working link.
