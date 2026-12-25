---
"@omega/cli": patch
---

Security: saved approvals count in the project they were given in, also when a link connects `.omega` to another project, and skills that such a link brings wait until you trust the folder.

Upgrade: who shares `.omega` between projects, or between two folders of one repository, by a link is asked once more in the linked folder, and "always" there covers the session. To save approvals for that folder, replace the link with a folder of its own; its chats, memory and skills then begin anew there as well. In a script, `/approve <command>` as the first line of what you pipe into `omega chat --trust-directory trusted` allows a command for that chat; `-p` has no such line. A git worktree whose `.omega` is a link to the main checkout goes on sharing its approvals; while those are from before 1.10, save the first new one in the checkout. `/skills` names the skills that wait and the folder to trust: run `omega permissions trust-directory trusted` there at a terminal, or `omega chat --trust-directory trusted`. If you saved or revoked approvals in a linked folder with 1.10, replace the link too: approvals from before 1.10 can still be in use there until then, and the other project asks once more as well.
