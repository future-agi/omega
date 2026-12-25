---
"@omega/cli": patch
---

Fixed: `--model auto` and `/model auto` now choose only among the providers your organization allows (`auth.allowedProviders` in the managed settings), at the start and for each question. A chat that names no provider starts on Vertex AI only when the list has `vertex`. A saved Future AGI sign-in that you did not name with `--backend` is still not held against the list.

Upgrade: `omega chat --model auto` no longer starts when it has to choose among your saved providers and key variables and that list has none of them. It names the list and sends nothing. Add a key for a provider on the list, for example with `omega login groq`, or ask the person who manages the settings to add yours. If you use Vertex AI without naming it, ask for `vertex` on the list.
