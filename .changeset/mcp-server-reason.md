---
"@omega/cli": patch
---

Fixed: when a local MCP server stops at start, the note now shows the reason the server itself gave, for example `server said: Error: DATABASE_PATH is not set.` Before, it only had `exited with code 1`. In that line Omega masks the environment values of four characters or more that it gave the server, credentials in its arguments (the value of an option such as `--api-key`, a password in an address, text shaped like a key) and your saved keys. A plain word given as an argument without such an option stays readable. When the server writes more than 8,192 characters, only whole lines from the end are used.
