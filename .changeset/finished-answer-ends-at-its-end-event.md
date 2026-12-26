---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a finished answer no longer stays "Working" until the model's connection closes, and is no longer thrown away and asked for a second time when that connection never closes or breaks. Some gateways and proxies keep it open long after the answer. Omega now closes it itself when the answer is whole and nothing more has come for five seconds. An answer is whole at `response.completed` on the Responses API and at `message_stop` on Anthropic; on Chat Completions, SAP AI Core and native Gemini when its finish reason and the token usage have come behind its last text or tool call, or 30 seconds after the last event when there is no such usage. As long as something still comes, usage, more text or a tool call, Omega reads on; a comment that only keeps the connection open does not count, and events without anything of the answer in them, such as a ping, are waited on for 30 seconds at most. Behind a call of a tool that your request does not have, as a gateway sends it that runs tools itself (the LiteLLM proxy does with MCP tools), it waits 30 seconds for the next round. A stream that stops without any end event is still reported as cut off.

Upgrade: nothing to change when your server closes the connection after its answer, as the vendors do. If you run a server that keeps it open and is silent for more than five seconds in the middle of an answer, behind an end event of its own, shorten that silence or leave the early end event out: what comes after it is not read.
