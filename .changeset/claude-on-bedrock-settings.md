---
"@omega/core": patch
---

Fixed: on Amazon Bedrock, a request to a newer Claude model no longer ends with a 400 because of a forced tool, a `temperature`, or a `top_k`, `top_p` or thinking budget in `additionalModelRequestFields`. As on Anthropic's own API, Omega offers the tool instead of forcing it, leaves the sampling settings out and sends adaptive thinking instead of a budget. `toolChoiceNotMet` and `appliedDefaults.notSent` say so.
