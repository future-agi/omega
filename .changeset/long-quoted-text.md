---
"@omega/core": patch
---

Fixed: a sandbox with `commandApproval` runs a command with long data in quotes again, such as one that writes a source file of 120,000 characters with `printf '%s' '…' > file`, or one that sends JSON with several objects. The checks for the rules, the risk and each program of the line now read a text once. A command can still be too large to check: it is then asked about, or refused where nobody can answer. Put its data into a file or a here-document in that case.

Upgrade: nothing to change.
