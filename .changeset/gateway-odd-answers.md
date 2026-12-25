---
"@omega/cli": patch
---

Fixed: `/credits`, the gateway's model list in `/model`, and `/tools` no longer end the full-screen chat when the gateway's answer lacks a field or has one of the wrong kind. What the gateway did not say is left out, and so is a transaction without an amount and a model or a tool that cannot be shown. Without a balance, `/credits` and `omega credits` say that it cannot be read.
