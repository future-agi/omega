---
"@omega/cli": patch
---

Fixed: on Windows, a set-up command of a worktree that `.omega/worktree.json` gives as one line, such as `"setup": "npm ci"`, now runs. Before, it never did, and the chat said that the set-up failed. In a folder that you trust it starts with the next new worktree. It has to be one line, and the worktree has to lie on a drive: on a network path nothing runs, and the message says so. For a list such as `["npm", "ci"]`, which Windows cannot start, the message now says to write one line.
