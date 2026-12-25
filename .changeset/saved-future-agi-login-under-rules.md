---
"@omega/cli": patch
---

Changed: `auth.allowedProviders` in the managed settings now also holds for Future AGI when no `--backend` names it, for the saved login and for its address in `OMEGA_MODEL_BASE_URL`. Before, a plain `omega chat` or `omega run` still sent to Future AGI when the list did not name it, although `--backend gateway` was refused. When the sign-in rules forbid that login, `omega chat` uses what it would use without it, for example another saved provider or the one that `--model` names, and a line says so. With `--model auto` it starts with the first saved provider or key variable that the rules permit.

Upgrade: when your company's people use Omega through Future AGI, add `"future-agi"` to `auth.allowedProviders`.
