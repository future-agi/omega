---
"@omega/core": patch
---
Fixed: the runtime's own retry of a model call (`modelRetry`) now works in a process that called `hardenIntrinsics()`, as the `omega` command does. An HTTP 5xx or a dropped connection was never sent again there. A retry wrapper from `createRetryingModelProvider` under the runtime now counts the runtime's resends too, so one model call is never sent again more often than the wrapper's `maxRetries`, whichever of the two did it.

Upgrade: nothing to change in most code. In a hardened process a failing model call on a provider without a retry wrapper can now be sent up to `modelRetry.maxRetries` times again, 3 by default. Pass `modelRetry: false` to send it once.
