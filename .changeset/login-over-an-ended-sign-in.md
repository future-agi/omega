---
"@omega/cli": patch
---

Fixed: `omega login` no longer explains how to keep both accounts when the provider has ended the one that is saved, for example with "OAuth access token has been revoked". The chat notes that in `connect.json`, and a new sign-in, a renewal or an answer takes the note away.
