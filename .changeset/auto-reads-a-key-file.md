---
"@omega/cli": patch
---

Fixed: when you said no to a provider's key variable and its key is in a file, `~/.omega/<provider>.key`, `--model auto` and `/model auto` use the key in the file. Before, that provider was left out.
