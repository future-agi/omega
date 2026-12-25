---
"@omega/cli": patch
---

Fixed: when a provider that you added yourself refuses its key, the chat now names the provider, its address and what to do. Before, it said `type /login`, which knows no such provider. For a key from a variable it says which variable to correct; for a stored key it gives the command that replaces it, `/provider rotate <account>`, after which you can send the message again; for a provider added without a key it says where to name one. `omega chat "<message>"` and line mode say the same on standard error; their standard output and exit codes are unchanged. The key itself is never shown.
