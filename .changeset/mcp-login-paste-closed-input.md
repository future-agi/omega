---
"@omega/cli": patch
---

Fixed: `omega mcp login <name> --paste` fails with exit code 1 and says why when its input ends before a code was pasted, for example in a script or a CI job. It ended with exit code 0 and nobody signed in.
