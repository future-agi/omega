---
"@omega/core": patch
"@omega/cli": patch
---
Fixed: a command line with a long list of names, or a loop over one, is checked whole, and checking long lines takes less time. Where a line is too long or nested too deep to check fully, the chat asks once for each run, also in full access, and the card says where the check stopped. In full access where nobody can answer, a line of which only a part was left unchecked runs as before, and one line on stderr says which part; it is refused once a deny rule, an ask rule, a managed policy or protected paths of your own are set. Where no rule and no protected path is set, nothing changes.

Upgrade: in full access, the chat can now ask about a very long command line. To run it without the question, save it as a script file and run that file. In `@omega/core`, a sandbox with `commandDenylist`, `forbiddenPaths` or `forbiddenNames` refuses a line that is nested too deep or too long to check fully.
