---
"@omega/cli": patch
---
Fixed: `omega setup` and its live check decide about a short model name as chat does. With `opus` on the denylist in the managed settings, setup refuses `opus` and sends nothing, and with `opus` on the allowlist it accepts it.
