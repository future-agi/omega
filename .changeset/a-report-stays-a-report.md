---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega chat -p "run the tests and tell me which fail"` only tells you which fail. Omega counted every command as a change of your project, also the test run itself, and then told itself to repair what fails: with all tools allowed it changed your source files, which nobody had asked for. Now the reminder at the end of such a run comes only when files of the project were really changed, and it asks to repair only what that change broke; other failing tests are named in the answer.
