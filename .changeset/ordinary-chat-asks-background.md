---
"@omega/cli": patch
---

Changed: an ordinary `omega chat` asks your terminal for its background colour and draws the full-screen chat for it, so warnings, errors and names read well in dark grey and light windows too, in every theme. It does not wait for the answer, and such a start saves nothing about your terminal. A terminal that does not answer looks as before, and there the notices and errors of Omega stay readable too when an earlier start was in a window of the other brightness. Windows, the Linux console and Emacs' own terminal are not asked.

Upgrade: nothing to do. `OMEGA_TUI_BACKGROUND=light` or `dark` still decides, and then nobody is asked.
