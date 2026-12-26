---
"@omega/cli": patch
---

Fixed: `/goal run` could start one round after the other without end and without a word. That happened when the model said that the goal is met and the second look at it failed or did not answer: more than 40 rounds in four minutes. Now the look is done once more, and then the goal pauses: "The goal looks reached, but nobody could check it: the model did not answer. /goal resume goes on." A goal that is met by reading alone has its look as well.

Added: `/goal resume` goes on with a goal that paused or that you stopped. A goal also pauses when five rounds in a row changed nothing and found nothing new.
