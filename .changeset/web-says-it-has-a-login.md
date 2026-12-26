---
"@omega/cli": patch
---

Fixed: `omega web --help` and the messages about `--allow-remote` said that the page has no login. It has one: the printed address signs you in. They say so now, and what is open without TLS: whoever can read the traffic can take over the login.
