---
"@omega/cli": minor
---

Added: the full-screen chat shows pictures in kitty (0.28 or newer) and Ghostty.

- A PNG that `view_image` or a browser screenshot returned appears in the tool's card, and a PNG you attach with `@` appears below a line with its name.
- Every other terminal keeps the text it had, and so do tmux, screen, SSH, Windows and `NO_COLOR`. `OMEGA_TUI_IMAGES=off` turns pictures off.
