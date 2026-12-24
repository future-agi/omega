---
"@omega/cli": patch
---

Changed: `omega chat --backend <name>` with a provider of your own that has no model yet now ends with exit status 1 and says that the provider has no models, and how to add one. In 1.9.0 it ended with exit status 2 and said that there is no such backend. An unknown name still ends with exit status 2. With `--json` the cause is `startup-missing-model`, where 1.9.0 gave `startup-unknown-backend`. With piped input the record still has `ok`, `cause` and `error`, and now `setupRequired` as well.

Upgrade: a script that tests for exactly 2 in this case should test for any status other than 0, and one that reads the cause should accept the new one.
