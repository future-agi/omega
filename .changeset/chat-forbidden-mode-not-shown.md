---
"@omega/cli": patch
---
Fixed: the full-screen chat no longer shows a permission mode that the managed settings forbid. Shift+Tab steps over it, and `/mode` says why it is not applied. The status line used to show such a mode, while each action still asked as in the default mode.
