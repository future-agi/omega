---
"@omega/core": patch
---

Fixed: a chart reads an amount with a decimal comma as it was written: "1.200,50" is 1200.5 and "12,5" is 12.5. They became 1.2005 and 125.

Upgrade: nothing to do. Dashboards you saved open as before.
