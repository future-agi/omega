---
"@omega/core": minor
---

Fixed: an error text keeps the name of a model or region that a header of your own sends as a route, such as `x-model: openai:gpt-4.1-mini` or `x-region: aws:us-east-1`. The secret of an `id.secret` or `id|secret` key, and of a login sent in base64 without the word `Basic`, is hidden also when an endpoint repeats only that part. `@omega/core` exports `sentCredentialValues`, which gives what to hide of a header and nothing for a route.
