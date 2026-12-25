---
"@omega/cli": patch
---

Fixed: on a GitHub Copilot sign-in, a Claude model named as Anthropic does, such as `claude-opus-5-5`, was refused with "The requested model is not supported." Copilot calls it `claude-opus-5.5`; Omega now asks once more under that name.
