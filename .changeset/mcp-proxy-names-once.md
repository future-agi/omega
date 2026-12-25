---
"@omega/core": patch
---

Fixed: on Windows, a proxy setting that you give an MCP server in its `env` now counts in any spelling, such as `https_proxy` for `HTTPS_PROXY`. Before this, the notice about proxy settings that the server did not receive could still name it.
