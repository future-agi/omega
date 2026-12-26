---
"@omega/sdk": patch
"@omega/cli": patch
---

Fixed: `omega fleet` and the fleet clients for TypeScript and Python find your agents with a key from Settings, without `--workspace` or `mode: "workspace"`. On a server that several organizations share they stopped at the operator's address with "requires an operator credential". Now they go on to the workspace of the key, and an agent that does not exist is answered with "Agent not found".

Fixed: `omega fleet rewind` and `fork`, and `rewind` and `fork` in Python, take the number of a step again. They said that every step is out of range.

Fixed: the runs of one agent have the ids that `logs`, `rewind`, `fork` and `getRun` take, and `limit` is kept.
