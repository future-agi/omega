---
"@omega/cli": patch
---

Fixed: `omega deploy --control-plane` prints a `Left out` line with the files that are not in the bundle, as the other deploys do. `omega deploy build` and `omega deploy dockerfile` give the reasons in the same words.
