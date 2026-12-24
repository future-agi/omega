---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega hub check`, `omega hub publish` and `omega deploy` finish when a file holds a run of several million letters and digits, such as encoded data on one line. Each part of a key pattern now reads at most 65,536 characters.
