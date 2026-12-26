---
"@omega/core": patch
---

Fixed: on Windows, the warning that an MCP stdio server did not receive a proxy with credentials names each variable once. Windows has one variable for `HTTPS_PROXY` and `https_proxy`, and the warning named both.
