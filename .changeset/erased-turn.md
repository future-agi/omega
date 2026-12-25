---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a turn in which `forget` or `/forget` erased a memory is no longer saved in memory itself. Your message and the answer often repeat what was erased, so the next chat could find it again there. The turn stays in the chat as before, and the lines you typed stay in the history of the arrow keys. In line mode, a line that is itself a rule, such as `/correct` or one with "from now on", is still saved as that rule. A turn in which nothing was erased is saved as always, and what an earlier part of the same turn had already saved stays.
In code, `OmegaRuntimeRunOptions.saveTurnNotes` lets a host decide this when the run already has its answer.

<!-- api-compatible: @omega/core/framework#OmegaRuntimeRunOptions - adds only the optional saveTurnNotes field, in a further declaration that merges with the others; every existing options object still compiles -->
