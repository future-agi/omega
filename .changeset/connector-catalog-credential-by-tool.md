---
"@omega/core": patch
---

Fixed: `createConnectorClient().execute(tenantId, "github__list_issues", ...)` sends the credential stored for the tenant. The name with two underscores is the one the catalog's own search and router return, and a call under it went out without the credential; only `github.list_issues` sent it. The Python client's `execute` is repaired in the same way.

Upgrade: nothing to change. A call under a name with two underscores that went out without a key, such as a read of public data, now carries the credential you stored for that tenant.
