---
"@omega/cli": patch
---

Fixed: on the team board, tasks that begin with the same words are told from where they differ, and a helper whose task gives it a title ("Corroborator: ...") is called by that title. Any other helper is called by the beginning of its task; "HUD/UI" or "walking/driving" in a task is no longer taken for a file, and no helper has the name of its leader. Names of helpers under a leader are no longer cut while there is room.

Fixed: the title of the team board counts every helper of the team, also those that have not begun ("13 helpers · 1 of 13 done", not "10 helpers · 1 of 13 done"). Steps of its plan that Omega does itself, after all helpers are done, are no longer shown as helpers that have not begun.
