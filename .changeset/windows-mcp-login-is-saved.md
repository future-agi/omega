---
"@omega/cli": patch
---

Changed: on Windows, saved MCP logins, MCP secrets and plugin secrets are encrypted by Windows for your account. Where Windows does not do that, for example in a remote login with a key, they are saved as text, and only when no account but yours, SYSTEM and the Administrators can open the folder and the file. When neither holds, Omega saves nothing and says what to do, for `omega mcp login` before the browser opens. Files that Omega 1.9.2 and 1.9.3 saved are read and encrypted with the next save.

Fixed: on Windows, a file with saved credentials that was encrypted for another account is kept, like a damaged one: a chat goes on, saving and logout are refused, and `omega mcp list` and `/mcp` say so. Omega 1.9.2 and 1.9.3 do not read the encrypted files: after going back to one of them, it keeps the files and asks you to delete them and sign in again. Older versions cannot save MCP logins on Windows.

Fixed: on Windows, the list of pinned MCP tools is verified again at the next start.

Upgrade: nothing to change. If you go back to Omega 1.9.2 or 1.9.3 on Windows, delete the saved login files that it names and sign in again, because it cannot read the encrypted ones.
