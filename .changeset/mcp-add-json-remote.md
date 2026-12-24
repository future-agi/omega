---
"@omega/cli": patch
---

Fixed: `omega mcp add-json <name> '{"type":"http","url":"https://…"}'` adds a remote server. The command only knew local servers and answered `add-json requires a "command" string`, although vendors print this JSON for their remote servers. It reads `url`, `type` or `transport` (`http`, `streamable-http`, `sse`, `auto`), `headers`, `authTokenEnv` and `trusted`; JSON with a `command` is read as before.
