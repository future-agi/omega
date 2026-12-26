---
"@omega/studio-ui": patch
---

Fixed: in a loop, every line of Studio's story shows what its own round called the tool with. All lines showed the arguments of the first round, for example `fetch_page(page: 1)` three times. The step view of one round lists the call of that round, and "It was called with" says that call's arguments, not what the step before it had returned. Arguments that were too long to be kept whole show their first part and their length.
