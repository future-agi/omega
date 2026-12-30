---
"@omega/cli": patch
---

Changed: fewer questions after Omega has read a file. A command that Omega's own rules refused no longer makes the commands after it ask, because it has read nothing. In a trusted folder where the system holds commands, a line that only prints what stands in the folder (`test -f package.json && cat package.json`, `jq .name package.json`, `awk '{print $1}' notes.md`) runs without a question also after something private was read. Your tests, git and everything that can send something still ask then. The card says in words what was read before. In the chat in lines the question is the last thing on the screen. In plan mode the model is asked to show a change that was not made in its answer.

Fixed: the rules of a company under `tools.deny` and `tools.ask` are read more strictly, in the chat, `omega web`, `omega code-worker`, `omega run`, `omega serve`, `omega dev` and schedules. A command that Omega could not read is refused with a sentence of its own, which no longer names a rule of the company.
