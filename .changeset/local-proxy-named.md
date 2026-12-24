---
"@omega/cli": patch
---

Fixed: when a proxy on this computer is not running, `omega chat` now says that the proxy at that address does not answer and names the variable it comes from, such as `HTTPS_PROXY`. It no longer asks you to start a model server there.
