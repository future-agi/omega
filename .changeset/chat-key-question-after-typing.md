---
"@omega/cli": patch
---

Fixed: `omega runs search --ai` with no backend saved in the chat config now uses the provider that a plain `omega chat` uses: a saved one, or the environment key you said yes to in the chat. Before, it said that no model backend is configured. A chat that runs on no provider yet, for example with `--no-onboarding`, no longer uses a key from the environment to fetch that provider's model list. After Esc at the question about a key in the environment, the setup guide starts with "connect a model" and does not offer that key again. Enter soon after the question no longer counts as yes when something was typed before it appeared.
