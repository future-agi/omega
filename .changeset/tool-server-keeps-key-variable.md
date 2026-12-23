---
"@omega/cli": patch
---

Fixed: an MCP server whose settings name a key variable such as `OPENAI_API_KEY` gets it from the environment also after you said no to that variable for the chat and saved another key. The no is about the key that the chat uses. Before, the server started without its key.
