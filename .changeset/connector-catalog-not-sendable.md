---
"@omega/core": patch
---

Fixed: a connector catalog call that has no real address or no request the service understands is not sent, and says why. The catalog has no address of your account for 18 connectors such as Zendesk, Shopify and Salesforce, only an example such as `https://your-subdomain.zendesk.com`, and a real call sent the request there, together with the stored credential. It now returns `ok: false` with "Nothing was sent" and asks for `baseUrlOverride`. The same holds for the 50 tools of Linear, Shopify, monday.com and DynamoDB for which the catalog names an operation but not the request the service expects, unless you pass a whole GraphQL query of your own as `query`. A dry run of such a tool still succeeds, and names the reason in `data.notSendable`. A call with a `fetchImpl` of your own, or a `transport` in the Python client, which changes in the same way, gets every request as before.

Upgrade: for one of the 18 connectors, pass your account's own address as `baseUrlOverride` to `execute`. Calls that already pass it, or a `fetchImpl` of your own, are not changed. A DynamoDB call that you sign yourself with `auth.extraHeaders` is refused as well: pass a `fetchImpl` to send it. A test that replaces `globalThis.fetch` for such a call now gets the refusal: pass its `fetch` as `fetchImpl`.
