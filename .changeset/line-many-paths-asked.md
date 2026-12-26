---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command line that names more paths or directories than the command check looks up is put to you in the chat, as other lines past a limit are. A protected path found in the rest of the line still refuses it. Where nobody can be asked, such a line is refused as before, and the answer says how to run it.

Upgrade: nothing to do in code that uses `@omega/core`. A `LocalSandbox` still refuses such a line; the refusal now reads "The command line names more paths or directories than can be checked, so it was not run. Save it as a script file and run that file, or split it into shorter commands."
