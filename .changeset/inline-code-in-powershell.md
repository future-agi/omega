---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox with `commandApproval`, and `omega code-worker chat`, now rate inline code in `powershell -Command` and `pwsh -Command` as high risk, as they do when the program is started directly. Inline code is what is passed to `node -e`, `node -p`, `python3 -c`, `ruby -e` or `perl -e`. With the default limit `moderate` such a line is refused. Since 1.9.1 this also holds for a line that assigns the output of any high-risk command to a variable, such as `v=$(node -p "require('./package.json').version")`. `omega chat` treats these lines as 1.9.0 did: in a terminal it asks, in a script, where nobody can answer, it refuses them.

Upgrade: to let such lines run in a sandbox, set `commandApproval.autoApproveMaxRisk` to `"high"`, which also lets every other high-risk line run, or answer for single lines in a `commandApprover`. An `allow` rule does not lift this limit. For `omega code-worker chat`, use `--profile` with a worker profile made with `autoApproveMaxRisk: "high"`, or `--no-command-approval`, which turns every command rule off.
