---
"@omega/cli": patch
---
Changed: a command line that Omega can not read to its end, because its variables and loops grow too large, is refused where nobody can answer: in a script, a one-shot chat or a server, also in full access. The refusal says so and names two ways to run the commands. With a person at the chat, Omega asks once for each run.

Upgrade: put the commands in a script file and run that file, or split the line into shorter commands.
