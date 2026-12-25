---
"@omega/core": minor
---

Fixed: when an endpoint refuses a request and repeats only a part of the key or of a header it got, the error text hides that part too: the secret of an `id:secret` pair, the credential after a scheme such as `ApiKey`, the login that a `Basic` value encodes and a value in a cookie, also in the form a URL has them in. Before, only the whole value was hidden, and the part was shown in the terminal and saved with the session. Parts shorter than 8 characters and ordinary words stay readable. `omega provider check --live` uses the same rule, and `@omega/core` exports it as `sentCredentialParts`.
