---
"@omega/cli": patch
---

Fixed: in `--json --events`, a secret that a reply cut at the output limit holds in two halves, one at its end and one at the start of the reply that goes on with it, is masked as a whole, also when that reply is withdrawn and sent again.
