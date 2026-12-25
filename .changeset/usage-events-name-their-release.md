---
"@omega/core": patch
"@omega/sdk": patch
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: the anonymous usage events of `omega serve`, `@omega/sdk`, the Python client and the VS Code extension name the version that sends them. They named the version before it. Events of `omega chat` and `omega dev` were right. No new field is sent.
