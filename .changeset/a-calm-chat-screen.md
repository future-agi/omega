---
"@omega/cli": patch
---

Changed: the screen of the chat is calm. It opens with the folder, the branch and what Omega does without asking, in two lines, without a frame. Your messages carry a `❯`. Omega's answers are plain text at the left edge, at most 100 columns wide, with nothing in front of a line. Code has no frame, and each line of it is one line for the terminal, so you can copy a long command with the mouse. One thin line stands above the message box, and words in the box stay whole. The row about the work stands under the answer. When you leave, the message box goes and one line says how to go on: `Saved. "omega chat --continue" goes on here.`

Changed: what a second look at an answer finds is said only when something that was made or changed is wrong or missing, as `Still open: ...`.
