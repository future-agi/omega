---
"@omega/cli": patch
---

Fixed: in a full-screen chat connected to a workspace server, Enter sends the command you typed in full. The menu there lists fewer commands, and Enter ran the listed one it showed: `/connect` ran `/connectors`, `/cd` ran `/help`, `/start` and `/state` ran `/onboard`. ↑, ↓ and Tab still choose from the menu.
