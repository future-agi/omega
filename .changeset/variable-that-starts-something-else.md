---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in `omega chat`, where commands run without a kernel sandbox, a command line that looks harmless but, through a variable, makes a program start or load something the line does not show now asks, such as `PATH=./x:$PATH git status` or `git status && HOME=x git log`. A program that runs your project's code anyway is not affected: `PATH=node_modules/.bin:$PATH eslint .`, `HOME=x npm test` and `cd api && PYTHONPATH=. python3 -m pytest` run as before. With another folder of your project in front of `PATH` (`PATH=./bin:$PATH npm test`) any program asks, because its own name may be a file of the project. A `PATH` with only `$PATH` and system folders (`PATH=$PATH:/usr/sbin`), a program that reads no such variable (`HOME=x ls`), and a value that starts nothing (`LESS=-R`) ask nothing either. Where nobody can answer, as in a script that runs `omega chat -p`, such a line is refused, unless the script passes `--dangerously-allow-all-tools`, which approves every tool call. In a kernel sandbox all these lines run as before, and so they do in a `LocalSandbox` with `commandApproval` and at each check of a scheduled command monitor. `omega web` cannot ask, so without a kernel sandbox it refuses them.

Added: `rateConfinedLine`, which rates a command line as one that runs in a kernel sandbox: `rateConfinedLine(() => classifyHardenedCommandRisk({ command }))`. `rateAskedLine` rates one that a person can be asked about: only then does such a variable raise the risk.

Upgrade: a script whose chat runs such a line without a kernel sandbox can run that command itself and give `omega chat` the output, or pass `--dangerously-allow-all-tools` where any command may run. `classifyHardenedCommandRisk` and a `LocalSandbox` with `commandApproval` rate these lines as before. If you show your own approval question, call the classifier inside `rateAskedLine` to ask about them too.
