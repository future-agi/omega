---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sign-in stays with the server it was sent to. When a server answers with a redirect to another host, Omega stops and names both hosts. This holds for `omega account login` and the account's other requests, for the gateway sign-in (`omega login`), for the token of a Vertex key file, and for the token exchanges of GitHub, GitHub Copilot and GitLab. A redirect on the same host is followed as before. If your server has moved, sign in at its new address.
