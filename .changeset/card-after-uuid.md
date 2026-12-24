---
"@omega/memory": patch
"@omega/core": patch
---
Fixed: a 15 or 16 digit card number joined to a UUID by a dash (`<uuid>-<card number>`) is now found and masked in memory writes, stored trajectories and the skill scan. A UUID, trace id, timestamp or counter joined to a UUID that way is still kept as it is.

Upgrade: nothing to change. Text stored before the upgrade is not scanned again.
