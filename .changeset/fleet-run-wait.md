---
"@omega/sdk": patch
"@omega/agent-server": patch
---

Fixed: `invoke` of `FleetClient` in `@omega/sdk` and in the Python client waits up to 10 minutes for the run it started. It gave up after 45 seconds, the time limit of one request, while the agent went on working. One request still takes at most 45 seconds, and a timeout that you set, for one call or for the whole client, limits the wait as before. The error of a wait that ran out keeps its class and code; its message now names the run, and says how to read it and that calling again starts the work a second time, unless both calls have the same `idempotencyKey` (`idempotency_key` in Python). A start that gets no answer says that the run may have been started. After the first 45 seconds the client asks for the status once a second. On an `omega serve` deployment a longer wait needs a credential that may read runs (`runs:read`).

Upgrade: a program that used the 45 seconds as its own time limit now waits longer. To give up after 45 seconds as before, pass `timeoutMs: 45_000` to `invoke` or to `new FleetClient`, or `timeout=45` in Python. Nothing changes for a program that sets its own timeout, or for runs that end within 45 seconds.
