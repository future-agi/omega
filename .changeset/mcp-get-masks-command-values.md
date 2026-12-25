---
"@omega/cli": patch
---

Security: `omega mcp get`, with and without `--json`, prints `[redacted]` in the place of a credential that it finds in a server's command, arguments or address. This includes the word after `redis-cli -a` and `sqlcmd -P`, as in the output of `omega mcp list`, `connect` and `edit`, and a password that was written as a number. Arguments that are one text, a list or an object inside the arguments, and other settings of the server with a credential in them are masked in the same way. The other values and references such as `${config:NAME}` stay as they are stored. `omega migrate` keeps a `${config:NAME}` reference too.

Upgrade: the configuration file is not changed, so it still holds the value itself. A script that took such a value from the output of `omega mcp get --json` has to read it from the file.
