---
"@omega/cli": patch
---

Fixed: on Windows, saving a sign-in or a key for an MCP server no longer makes you the owner of a folder that Omega did not make and that you named in `OMEGA_HOME`. A folder that belongs to you, to SYSTEM or to the Administrators is used as it is. In one that belongs to somebody else, Omega saves only what Windows encrypts. Where Windows does not encrypt, Omega says that the folder belongs to another account and asks for another one.
