---
"@omega/memory": patch
---

Fixed: the first memory search after a start no longer takes minutes in a project whose names mostly start with the same word, such as "Project Alpha" and "Project Beta". Each such name was compared with every other one and with every record, so the time grew much faster than the memory. It now grows with the size of the memory: with thousands of such names, 1,500 chat turns took 78 seconds and take under 3. The results and their order are the same.
