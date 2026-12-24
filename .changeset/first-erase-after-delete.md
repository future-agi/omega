---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: the first `omega memory delete <id> --erase` after a plain `omega memory delete <id>` no longer reads `verified: true` while another record of the same person, workspace or session holds the same text. Only the second run said so before. It now exits 1 with the reason in its receipt, as the second run did. Erase the other record, then run the command again. A store without a data key keeps no digest of the text, so it still cannot see such a copy.
