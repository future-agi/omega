---
"@omega/cli": patch
---

Fixed: stored credential lifecycle and lock recovery — scrub deleted secrets from backup files, use `@omega/core` `withFileLock` for race-free stale-lock recovery on `connect.json` and `providers.json`, refuse a command that stores or deletes keys, or signs in or out, with exit code 2 when `OMEGA_PROFILE` is not a valid profile name (every other command goes on as if it were not set, as in 1.9.0, and says so in one line on stderr), skip auto-migration on logout, and prevent orphaned or cross-project key deletion on custom provider add/replace/remove.

Upgrade: if `omega login`, `omega logout`, `omega auth remove` or another command that changes keys now stops with exit code 2 and names `OMEGA_PROFILE`, correct or unset that variable and run the command again. 1.9.0 ran them on the default home.
