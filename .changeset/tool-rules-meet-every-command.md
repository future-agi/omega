---
"@omega/core": minor
"@omega/cli": patch
---

Security: a `tools.deny` or `tools.ask` rule for a command now applies to every command of a command line, in the managed settings and in permission profiles. `shell:npm publish*` covers `npm publish` behind `&&` or `;`, in `$( )` and in a script given to `bash -c`. A variable in the line counts as the command gets it. The rules also hold for the command of `/schedule when <command> then <prompt>`, when you make the schedule and before each run.

Upgrade: such a rule can now refuse, or ask about, a longer line that contains its command, and stops a schedule whose command it names. Check patterns that are wider than you mean: `shell:rm*` also covers `rmdir`, so it now stops `make && rmdir build`; write `shell:rm *`, with a blank before the star, to cover `rm` alone. To be asked instead of refused, move the rule from `tools.deny` to `tools.ask`. Patterns such as `*npm publish*` work as before. A line that Omega cannot read to its end is refused or asked about where a rule names a command: split it into shorter commands.
