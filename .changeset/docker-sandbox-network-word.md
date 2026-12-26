---
"@omega/core": patch
---

Changed: a `docker` sandbox whose `network` is a word that Omega does not know, such as `"off"`, gives its containers no network, and one warning names the value and the right words. A known word in another case, such as `"None"`, counts as that word.

Upgrade: if a container of `@omega/core` has no network after the update, look at the `network` of its sandbox. Set `"full"` for the usual network, or leave it out.
