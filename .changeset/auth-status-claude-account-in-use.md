---
"@omega/cli": patch
---

Fixed: `omega auth status` shows a signed-in Claude account like every other sign-in. It said "not used, kept in quarantine" about an account the chat was using, and with `--json` it answered `configured: false` and `quarantined: true`; now it is `configured: true`. The question before an Anthropic API key replaces that account no longer says "quarantine" either.
