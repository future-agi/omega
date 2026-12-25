---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a `!` command, `/test`, `/lint` or `/run` that failed, was refused or was declined no longer shows a green check or `✓ done`. The status line says how it ended, such as `✗ failed after 3s — exit 7` or `✗ did not run`, and for a `!` command the list under the input says the same. One you stop with Esc shows as stopped.
