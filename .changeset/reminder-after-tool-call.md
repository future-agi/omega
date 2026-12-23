---
"@omega/core": patch
---

Fixed: on a Chat Completions route that keeps the runtime's reminders in place (`keepsTurnHints`: a gateway, a provider you added), a reminder after a tool call is now added to the end of the tool's result. It was a user message of its own, which some servers refuse ("Unexpected role 'user' after role 'tool'"), and the turn ended there. A reminder that was a system message in the middle of the conversation on such a route now goes to the end of the message before it as well. Where a reminder is added to a tool's text, a `<system-reminder` tag in the tool's own output is sent as `\u003csystem-reminder`, so it does not pass for one of the runtime's. Two user messages in a row, as after `/compact`, with a saved plan or when the runtime asks again after an empty reply, are sent as one message on such a route, because some servers refuse the pair. When the runtime asks again after a tool call, that text goes to the end of the tool's result.
