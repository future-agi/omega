---
"@omega/studio-ui": patch
---

Fixed: Omega Studio's board of a society says what it knows. When the society's events carry no tokens and no cost, it says "Spend not reported" where it said "$0.0000 · 0 tok", as if real model calls were free. A member that works in several teams has Pause, Resume and Stop for each of them, so Resume goes to the team that is paused; before, it went to the member's latest task, and the paused team stood still until the run's time limit. While a swarm is held the board says so, and each control says what it did, not only "delivered".
