---
"@omega/core": patch
"@omega/cli": patch
---

Improved: masking keys in saved text takes less time, most of all in text with many lines. `redactSecretsInText` no longer looks for email addresses, card numbers and phone numbers, which it never masked. The masked text is the same. A text with more than about 100,000 email addresses is now masked and no longer stops with "Maximum call stack size exceeded".
