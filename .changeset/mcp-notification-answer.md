---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: remote MCP servers that answer a notification with an empty JSON-RPC result, such as Hugging Face's at `https://huggingface.co/mcp`, connect. Omega stopped right after the greeting with "MCP HTTP notification response contained an unexpected body." and the server had no tools. A body that is not JSON-RPC, or carries an error, is still refused.

Upgrade: nothing to change. `McpHttpClient` keeps its options and methods, and servers that connected before are read as before.
