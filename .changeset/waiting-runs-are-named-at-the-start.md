---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Changed: `omega dev` says at its start which queued and delayed runs of an earlier one it takes over. They start by themselves and may send something, and no line said so. It tells how many there are, when the next one starts, and that `--queued-runs-on-restart cancel` cancels them. When it stops while runs still wait, it says that too. The page of a delayed run says when it starts, not "is starting…".
