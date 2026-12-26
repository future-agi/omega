---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: while a web search without a key waits for its turn, the full screen now says why it waits and that it goes on by itself. Before, it looked like one very slow search. When more searches wait than the free search takes, Omega leaves some out and says that, and no longer that the free web search does not answer. The result of such a search has `reason: "free_search_too_many"`.
