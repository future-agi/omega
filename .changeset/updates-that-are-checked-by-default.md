---
"@omega/cli": minor
---

Added: `omega update` checks the signature of Omega's own GitHub releases without any setting and names the key that signed them. A release that is not signed with it is refused, and nothing is changed. Other release servers work as before.

An update that npm could not install is tried again at the next hourly look, and the update of an install.sh copy waits until the last window is closed. `omega gateway service install` runs the Telegram bot as a systemd or launchd service.
