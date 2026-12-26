---
"@omega/cli": patch
---

Fixed: `omega auth status` lists every sign-in you stored. A ChatGPT account, and an account of a provider from your providers file, was missing from the list, and the Codex sign-in was still offered as "found, not used yet" after you had signed in to ChatGPT.
