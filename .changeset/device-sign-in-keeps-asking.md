---
"@omega/cli": patch
---

Fixed: one lost connection, one server error or one page of a hotel network while a sign-in waits for its device code no longer ends the sign-in. Omega keeps asking until the code expires, and `omega login <vendor>` says that the server did not answer. This holds for every provider with a device code, for `omega login --provider <name> --device` and for the Gateway's `omega login --device`.
