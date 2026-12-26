---
"@omega/cli": patch
---

Changed: "Files of this chat" under Down says what was done with each file: "new", or "changed, +12 −3". Enter shows the changed lines first, then "Open the file", "Show in folder" and "Copy the path". The lines have the numbers that they have in the file now, also after several changes to it; if something else has written to the file since, they stand without numbers. A file that Omega did not change stands below the others as "only read" or "named in an answer", and what `/undo` took back is no longer in the list. A file that could run something shows its lines too; Omega still does not open it. In a chat that was opened again, files from before are "named in an answer".
