---
"@omega/cli": patch
---

Fixed: `/test` and `/lint` said that they run through the sandbox, also on a Linux host that does not isolate the shell. There they now ask before they run, like the agent's own commands, and the help says so. In full access nothing asks. In a script, where nobody can answer, they run as before and one line on stderr says that they ran without a question.
