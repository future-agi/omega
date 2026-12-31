---
"@omega/agent-server": patch
---

Fixed: a schedule that names a webhook is refused with the true reason. `omega dev` sends callbacks only for runs started directly, and `omega serve` names the settings it needs, or the one that is wrong. Both had said that callbacks need a deployment on Future AGI.
