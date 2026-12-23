---
"@omega/cli": patch
"@omega/memory": patch
---

Fixed: `/dream` works in a line-mode chat. In earlier releases it stopped partway there with an error, after it had already saved merged memories.

What such a dream left cannot be undone afterwards: it has no receipt, so `/dream rollback` does not find it. The merged memories stay in the memory file, and the memories they came from are still there too. The next dream does not merge those again. To remove one, use `/forget`. That dream may also have marked one of two conflicting memories as replaced, changed the weight of some memories, and set aside operational notes nobody had used. Those changes stay too.

A dream that is interrupted now loses nothing. It keeps a copy of each memory before it changes it. If the dream fails, it takes back its changes and gives the reason. If the process is stopped, `/dream history` lists the dream as `interrupted`, and `/dream rollback <id>` undoes what it did. On the machine where the process stopped, a new dream or the rollback can start at once. Where Omega cannot tell that the process is gone, the memory file stays reserved for the stopped dream for up to 5 minutes, and until then a new dream or a rollback is refused.

What you, or another program, change, erase or remove while a dream runs now stays that way, also when the dream fails, is stopped or is rolled back. `/dream rollback` and `omega memory dream rollback` name the memories they left as they are. An erased memory is removed from the copies of a dream too.

`/dream status` and `/dream history` now also wait until the folder is trusted. `omega memory dream schedule` is refused for a memory file that is only read.
