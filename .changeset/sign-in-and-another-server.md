---
"@omega/cli": patch
---

Changed: when `ANTHROPIC_BASE_URL` names another server than Anthropic's, and `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set, Omega sends that key there and not your saved Claude sign-in, unless you said no to that key or the managed settings allow only sign-ins. Before, a saved sign-in came first, so the server got the token of your account. Without such a key the sign-in goes there as before, and the first lines of the chat (stderr in a script) name the server and the variable for a key. The same holds for a saved GitHub Copilot sign-in with `GH_HOST` and `GITHUB_TOKEN`, and for a saved GitLab sign-in with `GITLAB_INSTANCE_URL` and `GITLAB_TOKEN`, unless you signed in to that server.

Upgrade: if a server in `ANTHROPIC_BASE_URL` needs your Claude sign-in, unset `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. A key file (`~/.omega/anthropic.key`) does not take the place of the sign-in; only a variable does.
