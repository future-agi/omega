---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a message no longer ends without an answer when a provider first answers 429 or a server error and then goes silent or drops the connection. With a second provider set up, the next request goes to that one; after a server error only where Omega would not ask the first one again. Omega does not change to a provider that your organization's rules forbid or that you signed out of. `--max-retries` still limits all requests of the message together, and Omega still asks before it uses a provider that charges for each request in place of a subscription.
