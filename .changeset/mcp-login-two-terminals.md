---
"@omega/cli": patch
---

Fixed: when `omega mcp login <name>` runs in two terminals at the same time, the sign-in that finishes last is the one that is used. Both could say "logged in" while the server still asked for a sign-in. A sign-in from the chat goes by the same rule.
