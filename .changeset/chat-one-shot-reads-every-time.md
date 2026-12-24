---
"@omega/cli": patch
---

Fixed: `omega chat -p` at a terminal runs every file read and search the model asks for, as it did in 1.9.0 and as it does when the output goes to a file. Only a chat a person types in tells the model on the third read in a row that the file has not changed.
