---
"@omega/core": patch
---

Changed: nobody is asked any more about a shell line that `terminal_exec` does not run, such as `echo a >> b`. The model gets the refusal at once and can send the line to the shell tool. Where `terminalExecShellLines` is `"shell"`, such a line is asked about and runs, as before.
