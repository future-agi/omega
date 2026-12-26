---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in a project with husky, lefthook or pre-commit, one yes can hold for `git commit` in a chat. Omega does not start these checks, and the card of every commit said so and asked again. Now the first card for git says it, names the command that runs the checks after the commit (such as `npx lint-staged --diff=HEAD~1`) when the hook file says it plainly, and offers `2`. After that the chat does not ask again until this sentence changes, and the result of every commit still says that they did not run and how to run them.
