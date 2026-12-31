---
"@omega/core": patch
---

Fixed: a crew that fails says why. `Crew task "research" attempt 1: Kickoff failed.` hid a missing API key in the error's `cause`; the message now continues with the first 300 characters of it on one line, with known keys masked. The `code`, `taskId`, `attempt` and `cause` are as before.

Upgrade: only the text of the message is longer. A program that compares it whole should read `code` and `cause` instead.
