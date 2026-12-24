---
"@omega/core": minor
---

Added: `deliverableNotes(spec)` returns the sentences that a made file shows about its data: what was not given, what was left out, and that it is an example. Put them into the answer of a tool that makes files. `DeckGenerationInput` takes `source` and `example`, and `DeckSpec` has the optional fields `missing`, `leftOut` and `example`.

Upgrade: nothing to do. The new names and fields are optional.
