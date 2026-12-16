---
"@omega/core": minor
---

Added: Linux mount `/tmp` tmpfs confinement (`isolateTmp`, `tmpRoot`, `tmpKeep`), `ModelStreamInterruptedError` (`eventsReceived`, `bytesReceived`, `transportCut`, `cause`), `isStreamTransportCutError`, `SseStreamContext` in `readServerSentEventData`, opt-in `resendStreamCutAfterOutput` retry handling, async PG16 queue/lease APIs (`enqueueAsync`, `leaseAsync`, `renewLeaseAsync`, `completeAsync`, `renewAllAsync`, `appendIfCurrentAsync`, `loadAfterAsync`, `statementTimeoutMs`, `WorkQueueStatementTimeoutError`), and `societyFiles` / `SocietyFiles` re-export from `@omega/core`.

Changed: `WorkQueueErrorCode` and `TenantLeaseErrorCode` add `"statement_timeout"` for Postgres statement-timeout errors.

Upgrade: If a consumer switches exhaustively on `WorkQueueErrorCode` or `TenantLeaseErrorCode`, handle the `"statement_timeout"` case (optional parameters and fields such as `ModelRetryOptions.resendStreamCutAfterOutput`, `readServerSentEventData` `context`, and `ModelStreamInterruptedError` `details` remain backwards-compatible).

<!-- api-compatible: @omega/core#ModelRetryOptions - only adds optional resendStreamCutAfterOutput?: boolean (defaults to false); existing callers and option objects stay valid -->
<!-- api-compatible: @omega/core/testing#ModelRetryOptions - only adds optional resendStreamCutAfterOutput?: boolean (defaults to false); existing callers and option objects stay valid -->
<!-- api-compatible: @omega/core#ModelStreamInterruptedError.constructor - only adds an optional trailing details parameter -->
<!-- api-compatible: @omega/core#readServerSentEventData - only adds an optional trailing context parameter -->
