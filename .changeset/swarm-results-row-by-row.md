---
"@omega/agent-server": patch
---

Fixed: a page of a swarm hub's results reads one result at a time and stops at the page's size limit. Before, the hub read up to 256 whole results first, so many very large answers could use up its memory. The pages are the same as before.
