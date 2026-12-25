---
"@omega/core": patch
---

Fixed: a dashboard shows an amount written as `(0)` or `-0` as `$0`. Before, the new page showed `-$0`, and the same dashboard showed `$0` when you opened it again.

Upgrade: nothing to do. Saved dashboards already show `$0`.
