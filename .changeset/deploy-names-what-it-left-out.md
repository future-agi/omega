---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega deploy bundle` calls only its own earlier output `the output file`. A path that is left out because of an ignore file now says `named in .dockerignore or .omegaignore`. The lines that name the left-out paths no longer print control characters from a file name. `--allow-secret-file` with a path that names no file of the project now prints a note on stderr instead of doing nothing silently.

Upgrade: nothing to do. The reasons in `--json` are unchanged.
