---
"@omega/cli": patch
---

Fixed: `omega plugins list`, `omega plugins verify` and `/mcp` say when the plugin registry cannot be read, and why. Before, they said that no plugin or no server was there. With `--json`, `list` and `verify` have the new field `registryProblem`. Their exit codes are the same as before. When a chat starts in a directory you have not trusted, a line names the project's skills that are not loaded.
