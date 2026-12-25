---
"@omega/cli": patch
---

Fixed: with `OMEGA_SEMANTIC_RECALL=1`, the rules about providers and sign-ins in the managed settings (`auth`) now also hold for the provider that turns memory text into vectors. When they do not allow it, no text is sent to it, recall goes on by words, and one line on stderr names the rule. Name a provider that is allowed in `OMEGA_EMBEDDER`.
