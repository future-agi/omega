---
"@omega/cli": patch
"@omega/hub": patch
---

Changed: `omega hub check` accepts only scripts named `build`, `dev`, `format`, `lint`, `start`, `test` or `typecheck` in an entry's package.json. It reads every package.json of the entry, and refuses an entry with a script, a file or a field that makes npm or pnpm run something at an install.
