---
"@omega/cli": patch
---

Fixed: `omega provider check <model> --live` asks the managed model policy before it uses the key. A model the policy refuses ends with the policy's words and exit code 2, and nothing is sent. With `OMEGA_LOCAL_ONLY` set, `--live` sends nothing to an address that is not on this computer and says so (exit code 1).
