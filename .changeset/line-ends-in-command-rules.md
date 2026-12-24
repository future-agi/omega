---
"@omega/core": patch
---

Security: a command policy (`createOmegaWorkerCommandApproval`, and `commandApproval` of a sandbox) judges every command of a line by its own rule, also where shells do not agree on where a part of the line ends: a here-document inside `$(…)`, a `${…}`, a `$[…]`, a `$((…))` or a `((…))`. Omega reads such a line in each way, and the strictest answer counts, so a line can be refused, or asked about, because one shell would run a command there that no other does. A line that ends inside such a part, however it is read, counts as not read: a policy with a `deny` rule or an `allow` list refuses it, one with only `requireApprovalFor` rules asks. A sandbox's `commandDenylist` reads a here-document inside `$(…)` the same way.

Upgrade: where a line is refused for this, write the end word of the here-document alone on its line, put text with quotes or brackets in a variable first (`text='…'; echo "${x:-$text}"`), close what is open, or save the line as a script file and run that. `@omega/core` has no changed exports.
