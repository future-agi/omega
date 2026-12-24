---
"@omega/core": minor
"@omega/cli": minor
---

Added: an `antiLeak.forbiddenNames` entry may end in `.*`: `.env.*` covers `.env.local`, `.env.production` and the like, and not the templates, whose last part is `example`, `sample`, `template` or `dist`. In a shell command it covers the usual variants: `local`, `dev`, `development`, `test`, `staging`, `prod`, `production`, `preview` and `ci`, each also with `.local` after it. `createForbiddenNameTest` answers the same rule for one name.

Upgrade: nothing to change. `omega chat` and `omega web` set no such entry: `.env.local` and `packages/api/.env` stay readable and writable there, and the `.env` at the root of the workspace stays protected.
