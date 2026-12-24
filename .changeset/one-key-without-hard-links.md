---
"@omega/memory": patch
---
Fixed: on a disk without hard links, two processes that made the first record of two encrypted memories with one configured key file (`encryption: { keyFile }`) at the same moment could each make a key, and one of the two memories could not be read afterwards. On such a disk only one of them now makes the key, and the other one uses it.
