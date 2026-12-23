---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux, a credential store in your home that a link leads to (a home kept with `stow`, for example) stays hidden from shell commands after the link is gone, in later sessions too. Omega keeps the real paths of such stores in `linked-credential-stores.jsonl` in its own folder. `omega doctor sandbox` names each place that is hidden though no link leads there now, and the line to delete to show it again.
