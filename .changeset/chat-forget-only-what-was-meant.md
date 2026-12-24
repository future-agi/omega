---
"@omega/cli": patch
---

Fixed: when you ask the agent to forget something, a search no longer decides what is erased. Before, its `forget` tool erased the first five results of a search, so up to five other memories could be lost for good while the one you meant stayed. Now it erases the memories it names by id after reading them, or the one memory whose full text it repeats. In every other case it erases nothing, reads the closest ones and picks or asks you. Its answer names what was erased and what is still stored, also when the whole organisation shares it.

Upgrade: `forget` with a `query` that is not the full text of one memory now erases nothing and returns the closest memories in `closest`, each with its id. Call `forget` again with the `ids` to erase.
