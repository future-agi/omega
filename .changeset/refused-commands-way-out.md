---
"@omega/cli": patch
---

Fixed: when this computer cannot confine commands and that is required, every command is refused, and the full screen said "Check the connection and configuration". Now the chat says once which setting asks for the confinement (`OMEGA_SHELL_CONFINEMENT`, the managed settings or the launch) and what to set; in the full screen it stands in the list of steps too. The same holds for a network limit that the computer cannot enforce. `omega chat -p` says it on stderr. `omega doctor` and `omega doctor sandbox` say that every command is refused, and why.
