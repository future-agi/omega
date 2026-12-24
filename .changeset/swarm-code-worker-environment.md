---
"@omega/core": patch
"@omega/cli": patch
---

Changed: `omega worker --swarm --code-worker` starts Claude Code with fewer of Omega's own variables, and so does a sandbox that inherits the environment. Your provider keys, Claude Code's own sign-in and your other variables are passed on as before.

Upgrade: nothing to do, unless a hook or an MCP server that Claude Code starts for you reads one of Omega's own keys or tokens from the environment: set it in that hook's or server's own configuration.
