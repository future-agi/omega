---
"@omega/cli": patch
---

Changed: warnings of Node.js and of Omega's own parts no longer stand between the words of a chat. `/doctor` lists them in the chat where they came up. What you must know at once is still told there, in one plain row: certificates that are not checked, an empty memory file, or something that Omega cannot hold. On Linux, `/permissions`, `omega doctor` and `omega doctor sandbox` say what a command could reach through one of your groups, such as docker. `NODE_OPTIONS=--trace-warnings` and `NODE_REDIRECT_WARNINGS` work as before.
