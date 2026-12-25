---
"@omega/cli": patch
---

Fixed: `omega dev` no longer restarts for ever when its own output goes to a file in the project, as with `nohup omega dev &` or `omega dev > studio.txt`. A file that another program fills with that output (`omega dev | tee studio.txt`) stops bringing reloads after three in a row, and the terminal names it. Any other file that changes after every reload, such as a text that an editor saves every moment, brings them again after five seconds without a change. A run that a reload cut off now says so in Studio's Graph and Chat, with the file that changed.
