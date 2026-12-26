---
"@omega/core": patch
---

Fixed: a custom provider that takes the output limit as `max_completion_tokens` works on a model that allows fewer output tokens than Omega's own limit of 65,536. The provider refused every message. Omega now lowers its own limit for that field too, as it does for `max_tokens`: it sends the refused message once more with the limit the provider states, and starts with that limit for the rest of the session.

Upgrade: nothing to do. A limit you set yourself is not lowered, and the provider's refusal of it is still shown.
