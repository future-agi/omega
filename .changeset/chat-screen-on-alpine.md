---
"@omega/cli": patch
---

Fixed: on Alpine Linux, `omega chat` no longer fills the screen with "ps: unrecognized option: x" and the usage text of `ps` while it works and when you leave it. The `ps` of Alpine (BusyBox) knows neither the options nor the column that Omega asked for; it is now asked in a form it understands.
