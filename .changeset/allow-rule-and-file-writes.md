---
"@omega/core": patch
---

Changed: an allow rule that names a command, such as `npm test` or `npm *`, no longer covers a line that also writes to a file, such as `npm test > log.txt`. This is about `commandApproval` of a sandbox and `createOmegaWorkerCommandApproval`. The refusal now says so and writes out the rule that allows the line. A rule for every line (`*`, `**`, `re:.*` or `re:^.*$`) covers such a line as in 1.9.0, also beside other rules. `2>&1` and `2>/dev/null` stay covered by every rule. A redirect to or from `/dev/tcp` or `/dev/udp` that stands in the line, in a `$(…)` or in the script of a shell's `-c` is covered by none of them, not even by a rule for every line.

Upgrade: where a line is refused for this, add the rule that the refusal writes out to `allow`, for example `bash -c 'npm test > log.txt'`. Or set `defaultDecision: "allowed"`, which lets every line run that no other rule and no risk limit stops. A line that opens `/dev/tcp` or `/dev/udp` needs one of these two as well.
