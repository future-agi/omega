---
"@omega/cli": patch
---

Changed: a scheduled prompt that continues a task tree in the full-screen chat now runs only for what you allowed when you scheduled it: the same tree with the same steps, in the same folder, at the same times, with the same permission settings. When the tree or the settings have changed, it does not run and does not wait on a card. The chat says why, and `/schedule list` keeps the schedule with the reason until you cancel it. When you close the chat and open the same session again in the same folder, the schedule goes on without a question again. A schedule without a saved yes, such as one from an older version, in a copy of the folder or with other times in its file, asks when it is due. In full access, or after you answered "this session" on a task-tree card, nothing changes.
