---
"@omega/cli": patch
---

Fixed: `omega plugins inspect` shows the arguments and the address of a plugin's servers the way `omega mcp list` does, with `[redacted]` in place of a key, and all these commands show a reference to a setting, such as `${config:NAME}`, as it is written. The fields of `--json` stay the same.
