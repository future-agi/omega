---
"@omega/cli": patch
"@omega/core": patch
"@omega/memory": minor
"@omega/agent-harness": patch
"@omega/code-worker-adapter": patch
"@omega/hub": patch
"@omega/studio": patch
"@omega/bench": patch
---

Fixed: an error about a broken settings file names the place and no longer quotes the file.

Upgrade: nothing to change. A program that looked for the words of `JSON.parse` in such an error finds the file there, and mostly the line and the column too.
