---
"@omega/memory": patch
---

Fixed: the first memory search after a start no longer takes many seconds in a project whose names mostly start with the same word, such as "Project Alpha" and "Project Beta". Each such name was compared with every other one and with every record, so the time grew much faster than the memory. It now grows with the size of the memory. In a test with thousands of such names, the first search in a chat history of 500 turns took 17.5 seconds and now takes 0.5, and with 1,500 turns it took 45 seconds and now takes 1.6. The results and their order are the same.
