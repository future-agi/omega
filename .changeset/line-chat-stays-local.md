---
"@omega/cli": patch
---

Fixed: `OMEGA_LOCAL_ONLY=1` now holds in `omega chat -p`, in scripts and in the chat without the full screen: nothing is sent to a provider elsewhere, also after `/model`. A key at a server of your own, such as one in `OPENAI_BASE_URL`, is accepted. A ChatGPT sign-in, or an `OLLAMA_HOST` on another computer, is not.
