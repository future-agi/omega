---
"@omega/core": patch
---

Fixed: when a person changes a call on its approval and approves it, the model is told in plain words that a person changed it, that the changed arguments replace what was asked for, and that it must not undo them or ask for the old version again. Before, it read only `approval: "edited"` with the new arguments, and when the change went against the request it could ask to take the change back. The sentence is the field `note` of the tool message, and of the result an MCP server gives for an edited call.
