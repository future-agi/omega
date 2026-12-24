---
"@omega/cli": patch
---

Fixed: after `omega profiles use work`, `/login` in the full-screen chat saves the key in the home of the profile "work", where the chat reads it, so the next message uses the new key. `/logout` deletes the key that the chat uses: the one of the profile, or the one in `~/.omega` when the profile has none. A newer key that another chat saved in the profile stays, and the chat says so. `/logout all` deletes the keys in both. The chat names the home each time, and says when the other home still has a key. While `~/.omega` still has a key for the default provider, `/logout` in a profile leaves that default as it is. The model list shows a provider as ready when its key is in either home.

Upgrade: earlier versions saved the key in `~/.omega` also with a saved profile. Such a key stays there: `/model openai` and `--model openai/...` use it when the profile has no key for the provider, and a chat that starts without `--model` asks you to sign in. When `OMEGA_PROFILE` is set, nothing changes.
