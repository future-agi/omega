---
"@omega/cli": patch
---

Fixed: in the full-screen chat, Ctrl-C on an approval card of a background task stops that task. It only denied the step before, so the task went on and offered an empty result to merge. The chat says when the task has stopped, also when that takes a moment, and a turn that runs beside it goes on.
