---
"@omega/cli": patch
---

Fixed: when an answer asks you something ("May I rename your file `docs`?"), the turn ends there. The second look at the work found the wished file missing and sent the agent back, and the agent did what it had asked about without your answer. Something that is wrong in such an answer is now one line below it.

Changed: the second look sends the agent back only for a part that is wrong or missing, or for an old test that was changed. What it finds about how the work was done (how many agents ran, which tool was used), about a figure without a source, or about something you did not ask for, is one line below the answer. When you only want to be told something, the agent writes its whole answer once more with the correction in it, and no file or note about the correction alone. What a team has only looked up ("use five agents to compare these five laptops") is answered as what Omega looks up itself: without a second look, which comes when something was made or changed.
