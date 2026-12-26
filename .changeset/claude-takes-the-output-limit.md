---
"@omega/cli": patch
---

Fixed: `--max-output-tokens`, `OMEGA_MAX_OUTPUT_TOKENS` and `maxOutputTokens` in models.json now count for Claude too, in the full screen, the line chat and a one-shot. Until now a chat asked Claude for at most 32,000 tokens in one answer, or for 4,096 with a model that thinks only when asked, however large the number was. A number above what the model writes is lowered to that, and one line says so: on stderr, or as a message in the full screen. When the service refuses a call with such a number, for example for a model that Omega does not know, the call is made once more, with the most that the refusal names or as it was made before. Without a number nothing changes.
