---
"@omega/agent-server": patch
---

Fixed: the ACP editor integration no longer sends OpenAI's `gpt-4o-mini` to a vendor that never served it. With `OMEGA_BACKEND` (or `OMEGA_ACP_BACKEND`) set to a vendor such as `deepseek`, `xai`, `mistral` or `ollama` and no model named, it now uses that vendor's own default model. For a vendor without a default, such as `bedrock` or `requesty`, it says so and asks for `OMEGA_MODEL`. OpenAI, Azure and the gateways that list `gpt-4o-mini` keep it, and a model you choose yourself is not changed.
