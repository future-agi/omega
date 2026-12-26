---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a call does not run and Omega itself names another call that does the same, the model takes that one instead of telling you to do it by hand. Before, "write this into a file in my home folder" often ended with a command to type yourself; now you are asked once and the file is written. Where the other way does something else first, such as a commit before you change the branch, the choice stays with you. After you have said no to something, nothing changes: no other way is offered then.
