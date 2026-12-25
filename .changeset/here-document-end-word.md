---
"@omega/core": patch
"@omega/cli": patch
---

Security: the check of a command line finds the end of an expansion and of a here-document as each shell does, and reads `time` with options as the shell or as the program of that name. Omega asks before it runs a line that shells read in different ways. To run it without a question, write it in one way: the end word of a here-document in plain quotes, such as `<<'END'`, and a brace inside `${...}` as `\}`.
