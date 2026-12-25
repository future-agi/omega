---
"@omega/cli": patch
---

Fixed: the chat's hints and other grey words can be read, in every theme. Hints, elapsed times, tool output and tips were drawn in a dark grey and then dimmed once more by the terminal, so on a dark background they nearly disappeared. No text is dimmed a second time now, and each theme's colours are made a little lighter or darker, in the same hue, where they did not stand out enough from the background. When the terminal does not say whether it is dark or light, grey words are its own text colour; `OMEGA_TUI_BACKGROUND=dark` tells Omega. Frames, code boxes and table lines are easier to see too. On terminals with 256 or 16 colours, greys no longer turn into the background colour, and with `NO_COLOR`, `/theme plain` or `/access on` hints are no longer faint.
