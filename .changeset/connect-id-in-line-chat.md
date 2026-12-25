---
"@omega/cli": patch
---

Fixed: `/connect <id>` in the line-mode chat, such as `/connect github`, says whether the connector is saved, what it still needs, and that only the full-screen chat can save it. Before, it printed the general overview. With `--json` it prints the same guide as before.

Fixed: a description that `/team-onboarding` shortens no longer ends in half an emoji. The same holds for the other texts that the chat shortens in this way.
