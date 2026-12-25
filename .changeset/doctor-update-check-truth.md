---
"@omega/cli": patch
---

Fixed: `omega doctor` said "update cache · checked just now" after a check for updates that never ran, for example in a source checkout on a detached HEAD, without a release server, or when the update server gave no usable answer. It now says when a check last got an answer and, when the last recorded try got none, why and what helps. A check counts too when the download or the installation after it failed. `omega update rollback` no longer counts as a check.
