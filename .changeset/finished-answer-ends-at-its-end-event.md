---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a finished answer no longer stays "Working" until the model's connection closes. Some gateways and proxies keep the connection open long after the answer, and the chat, and the next step of a run, waited for all of that time. When the connection never closed, the same answer was asked for, and could be billed, a second time, and the run then failed with "Model stream stalled". The answer now counts as complete at the vendor's own end event (`response.completed` on the Responses API, `finish_reason` on Chat Completions, `message_stop` on Anthropic, `finishReason` on native Gemini). Omega waits at most one more second for what some servers send after it, such as the token usage or `[DONE]`, then passes the answer on and closes the connection. A connection that breaks after the end event no longer fails the finished answer, and neither does a gateway that ends a Responses stream a second time after `[DONE]`. A stream that stops without its end event is still reported as cut off.

Upgrade: nothing to change in your code. Streams of `@omega/core`'s Responses, Chat Completions, Anthropic, native Gemini and SAP AI Core providers end earlier only when the server keeps the connection open. If you run a server that sends the token usage more than one second after its end event, send it sooner: usage that comes later is not recorded, and under a `spendBudget` such a call is charged its whole reservation.
