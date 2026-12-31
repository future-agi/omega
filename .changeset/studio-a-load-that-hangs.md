---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: one file that never finishes loading, for example with an `await fetch(...)` at its top to a server that does not answer, no longer stops all of `omega dev`. After 30 seconds of waiting it is the load error of that agent, which names the file; the other agents go on. Saving the repaired file loads it at once: before, the save waited for the load that hung, and only a restart of `omega dev` helped.

The hint for a missing package says that a save is enough after the install; it asked for a restart. For a package of Omega it names the one to install under its published name.
