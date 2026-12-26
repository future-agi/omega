---
"@omega/cli": patch
---

Fixed: keys that Gemini CLI and Codex take from the shell work after `omega migrate` and `/import agents`. `"Authorization": "Bearer $NAME"` from Gemini CLI was sent as that text, and a server that Codex starts with `env_vars = ["NAME"]` got no key. Omega now keeps the name and reads the value when the server starts; a name that is not set is named, with the way to set it.
