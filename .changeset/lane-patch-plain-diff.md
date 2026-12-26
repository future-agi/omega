---
"@omega/cli": patch
---

Fixed: the patch that Omega saves before it removes a background lane's checkout holds the lane's work whatever your git diff settings are. With `diff.submodule` set to `log` or `diff`, or with colors always on, a changed submodule was taken for saved and its checkout was removed, and with a text converter the patch held the converter's output instead of the file. Omega now writes a plain diff and keeps the checkout of a changed submodule.
