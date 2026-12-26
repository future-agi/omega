---
"@omega/core": minor
---

Fixed: `withModelResponseCache` and `withSemanticResponseCache` now carry the `requestModel` of the provider they wrap, as Omega's other wrappers do. Traces of a cached model name the model it requests, and a managed model policy on `omega serve` or `omega dev` can judge it.

`wrappedProviderForDetection` is exported for Omega's own packages: Studio reads with it which provider a budget or a cache wraps.

Upgrade: nothing to change. The trace of a cached model named no request model before, and an export filled the gap with the provider's own ID; both now name the model the provider requests.
