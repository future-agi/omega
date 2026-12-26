---
"@omega/cli": patch
---

Added: a rule that names a folder or a file, such as "never change a file in the folder prod", brings a question before a step changes something there, with No marked, also with full access as far as Omega can see the change coming. The question names the rule and says what the step does, such as "This deletes files." A script or program that Omega runs can still change files there, and Omega says so when it saves the rule.
