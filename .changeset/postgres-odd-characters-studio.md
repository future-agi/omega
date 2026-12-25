---
"@omega/studio": patch
---

Fixed: on a server started with `omega serve --run-store-url`, deleting a run, clearing old runs away, showing a run that has a webhook and naming a thread could fail when a text held a NUL character or half of an emoji. They work now, also with runs that are stored already, and a run whose workflow holds such a text can be approved. In the name of a thread, a NUL is stored as `�`.

Upgrade: nothing to do.
