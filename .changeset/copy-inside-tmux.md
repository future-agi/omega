---
"@omega/cli": patch
---

Fixed: `/copy` works inside tmux with tmux's own settings, also over SSH. Omega now hands the text to tmux, which puts it into its own buffer and passes it on to your terminal's clipboard. Before, Omega said it had sent the text, and tmux 3.3 and newer dropped it.
