---
"@omega/cli": minor
---

Fixed: Eliminate TUI typing stalls during active streaming/tool work, accelerate coalesced wheel/trackpad scrolling with O(1) anchor tracking, fix drag-to-select and unwrapped clipboard copy (with `/mouse` toggle and `Ctrl+Shift+C`), coalesce hover motion to hit-target transitions with 3-tier surface elevation, center broad viewports (`220x50`–`260x60`), consolidate loading/thinking shimmer animations onto a single `80ms` clock, and update live context `% left` across every model call and `/compact`.
