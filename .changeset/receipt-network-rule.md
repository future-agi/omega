---
"@omega/cli": patch
---

Fixed: `/sandbox` and `/permissions` show the network rule the chat was started with, from `--sandbox-network` or a permission profile, instead of `full (not restricted)`. `/permissions` names a restricted network in a `Network:` row, and says when this host refuses every shell command because it cannot keep the network rule or the required confinement. The JSON forms report the same.
