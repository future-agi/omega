---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when Claude sent a reply that did not match the asked format and Omega asked once more, a streamed run counted both requests as the size of one. A long run could then drop old tool results, and a chat could compact itself, about twice as early as needed. The usage and the cost still count both, as both are billed.
