---
"@omega/core": patch
---

Fixed: when a model server accepts a call and then says inside its streamed answer that it has no room (`server_is_overloaded`, `no_capacity`, `slow_down`, or too many requests), the call is sent again, as after a 503 or a 429. Before, a Responses call ended the run at once, because the frames that open the answer and the failure itself counted as output. It is not sent again when a part of the answer or a token count came first, when the quota is spent, or when the server failed for another reason. A failure told with `response.failed` now keeps the provider's code (`providerCode` on the error, `code` in the event's metadata).
