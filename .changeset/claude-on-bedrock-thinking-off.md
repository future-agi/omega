---
"@omega/core": patch
---

Fixed: on Amazon Bedrock, `thinking: { type: "disabled" }` in `additionalModelRequestFields` no longer ends with a 400 on Claude Opus and Sonnet 5.5 and 5.6, and on Claude Fable 5 and Mythos 5 and later. These models always think, so Omega leaves the setting out, and `appliedDefaults.notSent` names it as `thinkingDisabled`.
