---
"@omega/cli": patch
---

Changed: The requests of a sign-in (the exchange of a code, a refresh, a revocation, a device code) now follow a redirect only on the provider's own host, or from http to https there, as model requests already do. A redirect to another host stops, and the message names the new host. Upgrade: if you see that message for a provider or an MCP server you configured yourself, enter the host it names in the token address.
