---
"@omega/cli": patch
---

Fixed: an answer that you type for the shell while Omega is stopped at a question no longer counts, also when `bg` came between, or when another program stopped Omega (`kill -STOP`). The approval card of a code worker is written again and asks anew, and `omega deploy --local-docker` takes no yes for a secret that it would leave out. In `omega chat --no-tui` the question takes no key in its first 0.3 seconds after `fg`, and a paste right behind `fg` is kept whole.
