---
"@omega/cli": patch
---

Changed: with `NODE_DISABLE_COMPILE_CACHE=1` and no `~/.omega/compile-cache` folder, an `omega chat -p` that ran no command ends 0.14 seconds after the last reply instead of 0.25 (median of 15 runs on one Linux machine). It no longer checks then whether its commands could write `~/.omega`, because there is no folder to delete.
