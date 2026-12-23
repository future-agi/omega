---
"@omega/core": patch
---
Fixed: when a permission profile or the managed settings refuse a file write, `withDeclinedWriteEnforcement` tells the model that a rule refused it. It used to say that the operator declined the write. The path stays closed for the rest of the turn, as before.
