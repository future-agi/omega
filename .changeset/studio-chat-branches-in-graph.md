---
"@omega/cli": patch
---

Fixed: the branches of a chat in Omega Studio's Graph, and links to a comparison.

- A message that you edited or had answered again in Chat is a branch of its turn in Graph and in the list of turns ("Turn 1 · Branch 2 · Edited message"). It was a turn of its own, so an answer could stand under a message that it does not belong to. Each run in a thread's `runs` now says where its message stands (`chat`: its turn, and the reply it follows).
- After a look at an older branch, the next message from Graph stays on that branch.
- The address of "Compare saved points" opens the same view after a reload, with a sentence for each change. "Compare with the run it came from" has an address too. A comparison started on the Runs page opens there as well, as on an agent's page.
- A fork has the same name in the page's head before and after a reload.
- With the arrow keys you can go on past a branch that waits for an answer. The question took the focus.
