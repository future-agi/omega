---
"@omega/cli": patch
"@omega/core": patch
---

Changed: a GitHub Copilot sign-in begins with the newest model that GitHub lists for that very account and that a chat can use, and no longer with `gpt-4o`. In the chat the models of the account are listed after the sign-in, and `/model` lists them from now on; it named only the default. Where the list cannot be read it is `claude-sonnet-5.6`, which every paid Copilot plan has. A model you chose stays, and so does one that `OMEGA_GITHUB_COPILOT_MODEL` names. Models use different amounts of a Copilot plan.
