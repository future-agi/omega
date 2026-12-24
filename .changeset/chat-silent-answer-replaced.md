---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a half answer that goes silent is now treated like one that was cut: the new answer takes its place, and if you press Esc or Ctrl-C first, or the new one fails too, the longer part comes back and is kept in the session. Before, the half answer could be lost, or stay with the new one written after it.
