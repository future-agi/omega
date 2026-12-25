---
"@omega/cli": patch
---

Changed: The requests of a sign-in (the exchange of a code, a refresh, a revocation, a device code) now follow a redirect only on the provider's own host, or from http to https there, as model requests already do. A redirect to another host stops, and nothing is sent there. Upgrade: if the sign-in of a provider or an MCP server you configured yourself stops working, look where its token address redirects to, and enter that address instead.
