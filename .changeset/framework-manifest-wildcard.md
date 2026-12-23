---
"@omega/cli": patch
---

Fixed: `omega framework commands` and `omega framework status` now find the manifest when its path holds a `*` or `?`, as `omega framework check` does. The Windows shells pass a `*` on as typed, so both commands stopped with `ENOENT`.
