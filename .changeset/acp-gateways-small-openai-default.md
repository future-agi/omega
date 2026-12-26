---
"@omega/agent-server": patch
---

Fixed: in the ACP editor integration, `OMEGA_BACKEND` set to `poe`, `aimlapi`, `inference` or `llmgateway-providers` with no model named uses `gpt-4o-mini` again. These gateways list it under that name. Before, the integration asked for `OMEGA_MODEL`.
