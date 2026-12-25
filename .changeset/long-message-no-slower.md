---
"@omega/cli": patch
---

Fixed: a very long message no longer gets slower with every step. After each step the chat read the whole message again (0.8 s at 10,000 steps, and an error from 64,000 steps on); it now goes on where it stopped (under 1 ms at 10,000 steps).
