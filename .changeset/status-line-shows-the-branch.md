---
"@omega/cli": patch
---

Fixed: the line at the bottom of the full-screen chat shows the branch you are on. After `git switch` or `git checkout` in the chat or in another terminal it kept the name of the branch from the start; now it is right after each answer.
