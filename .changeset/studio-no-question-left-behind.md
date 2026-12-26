---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: A run in Omega Studio that waits for several answers at once no longer keeps a question that nobody can answer. When a second answer came while the run was going on with the first one, it was refused, and its old question stayed under "waiting for you" beside the one asked anew until the run moved on again.
