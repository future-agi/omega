---
"@omega/sandbox-hosted-provider": patch
---

Fixed: a managed sandbox on a hosted provider keeps the permissions of its files when it sleeps and wakes up, so its scripts still run. `createWorkspace` of these providers now sets the `fileModes` it is given, and refuses a mode outside `0o000` to `0o777` with `invalid_workspace`. Links, empty folders and dates are still not kept there.
