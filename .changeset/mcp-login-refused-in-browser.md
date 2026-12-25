---
"@omega/cli": patch
---

Fixed: when you refuse the access in the browser during `omega mcp login <name>`, the page says "Not signed in." and the terminal says that the access was refused. The page said "MCP server authorized." and the terminal "callback had no authorization code." Another reason the sign-in page gives, such as a scope it does not know, is named in the terminal too, also for a redirect address pasted with `--paste`. The page now waits until the sign-in is complete, so it also says "Not signed in." when the server then refuses the code, or when the redirect comes back without its check value (`state`). It says so too when Omega could not save the sign-in, for example because the settings file cannot be written: nothing is stored then, and an earlier sign-in keeps working. The command also ends when the browser keeps its connection open.
