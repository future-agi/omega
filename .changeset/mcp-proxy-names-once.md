---
"@omega/core": patch
---

Fixed: on Windows, the notice about proxy settings that an MCP server did not receive named each variable twice. A proxy setting that you give a server in its `env` now also counts there in any spelling, such as `https_proxy` for `HTTPS_PROXY`.
