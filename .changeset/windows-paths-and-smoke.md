---
"@omega/core": patch
"@omega/cli": patch
"@omega/studio": patch
"@omega/agent-server": patch
"@omega/bench": patch
---

Fixed: on Windows, relative paths written with a backslash work for the programs of plugins and for the bridge command that `omega deploy` checks. Omega Studio names the file and line of a TypeScript syntax error there, and the welcome screen of the chat shows your home folder as `~`.

Upgrade: nothing to change.
