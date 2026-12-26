---
"@omega/core": patch
---

Fixed: a command that could not write a file outside the folder, and then went on with something that worked (`echo done > ~/notes.txt; ls`), was shown as a step that went well. It now counts as failed, and the agent is told that this part did not happen. A line that has an answer for it, such as `mkdir x || echo no`, is as before.

Upgrade: nothing to do.
