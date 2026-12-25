---
"@omega/cli": patch
---

Fixed: `/model` in the full-screen chat names the gateway as the provider in use when only the environment names it (`OMEGA_CHAT_LIVE=1` with `OMEGA_MODEL_BASE_URL`). It showed `echo` there, the offline provider, so Enter twice, meant to keep the model, switched the chat to it.
