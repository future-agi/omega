---
"@omega/core": patch
---

Fixed: a tool whose input schema has `properties` that is not a map (`null`, a list, or text left by a script that wrote the JSON) no longer makes every request fail on a llama.cpp server with "properties must be an object". The Chat Completions route sends an empty map for it, so the other tools work and the model can call this one without arguments.

Upgrade: nothing to change. A schema with a map of properties is sent as before.
