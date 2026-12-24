---
"@omega/core": patch
---

Security: a command policy and a sandbox with command rules do not allow a command line that could not be read to its end with certainty: one that is nested in more than eight levels (each `$(…)`, `${…}`, `$((…))`, `$[…]` and `<(…)` is one), or that has a quote, a bracket, a sum or a here-document whose end is not certain. An `allow` list, a `commandAllowlist` and a policy that denies by default refuse such a line, and an `allow` list also refuses a `[[`, `case` or `for` without an end. With a `deny` or `requireApprovalFor` rule the line is asked about, or denied when a `deny` rule matches a command that was read. A sandbox with such rules, or with protected paths, does not run it, and its message says why. Where shells end a part of a line at different places, the rules and the risk rating see the commands of each reading.

Without rules, or with only `allow: ["*"]`, an end that is not certain is no reason to ask. One thing is new there: a line nested in more than sixteen levels is asked about when some of them are `$[…]`, as it was before with the other forms.

Upgrade: if a line is refused or asked about for this reason, split it into shorter commands, or save it as a script file and run that file. Put the end word of a here-document on a line of its own. An `allow` rule that is the whole line still lets it run where no `deny` or `requireApprovalFor` rule is set. In PowerShell, a line with an odd number of backticks, as in ``"`n"``, after `((`, `${…}` or a `$(…)` that holds quotes or braces counts as one whose end is not certain: write `[Environment]::NewLine` instead of the backtick, or save the line as a `.ps1` file and run that file.
