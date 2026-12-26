---
"@omega/cli": patch
---

Fixed: "create me a game, use 1000s of agents" was sent back up to three times after the game was finished, because the check after the answer missed the thousands of agents, and the answer ended with "An independent check could not confirm this". The check now judges what was made, not how many agents made it. It still refuses an answer that claims more agents than there were.
