---
"@omega/core": minor
---

Fixed: the secret of an `id.secret` or `id|secret` key, and of a login sent in base64 without the word `Basic`, is hidden also when an endpoint repeats only that part. `@omega/core` exports `sentCredentialValues`, which gives the value of a header and the parts of it to hide, and `sentValueNamesRoute`, which says whether that value names a model or region. A model or region behind a known vendor name, as in `x-model: openai:gpt-4.1-mini` or `x-region: aws:us-east-1`, stays readable when an error text names it alone.
