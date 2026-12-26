---
"@omega/cli": patch
---

Fixed: `omega provider add <provider>` at a terminal now asks for the key with hidden input and checks it with the provider before it is saved. Before, it stopped with "No key supplied" and a command for Linux shells. In a script nothing waits for input: without `--key-stdin` or `--key` the command ends with the same message and exit code 1.
