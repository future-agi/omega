---
"@omega/cli": patch
---

Changed: in the full-screen `omega chat`, `/model claude/<model>` and `/model claude:<model>` go to a provider you added as `claude`, as `/model claude <model>` does. The same holds for every other id that is also a name of one of Omega's own backends, except the other names of Claude Code (`claude-sub`, `claude-subscription`) and Vertex AI (`vertex-ai`, `gcp-vertex`), which still mean those. A switch to such a provider counts until you close the chat, and the line says so: a saved `claude` starts Anthropic, and a saved `local` the offline echo.

Upgrade: with a provider of your own called `claude`, type `/model anthropic <model>` for a model of Anthropic. To start chats on a provider of your own called `claude` or `local`, add it with another `--id`.
