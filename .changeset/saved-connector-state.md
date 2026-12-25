---
"@omega/cli": patch
---

Fixed: `/team-onboarding` says that a connector is saved, and which key or sign-in it still needs. Before, it said "connected" as soon as `/connect <id>` had saved the connector. With `--json`, each saved connector has the same words in `state`; `connected` still means that it is in your config.
