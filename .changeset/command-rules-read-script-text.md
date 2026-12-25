---
"@omega/core": patch
"@omega/cli": patch
---

Security: command rules now read a script given to `bash -c`, `sh -c`, `eval` or `trap` the same way as the same command typed directly. Upgrade: nothing to change; a deny or ask rule can now also apply inside such a script; a script too long to check is refused with a hint to save it as a file.

Changed: beside a deny rule, one command that holds more than about a thousand commands in scripts with variables in them (`sh -c "… $X"`) can be refused although 1.10.1 ran it. Save it as a script file and run that file.
