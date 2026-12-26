---
"@omega/cli": patch
---

Fixed: in the full-screen chat with keys for two vendors, a message no longer ends without an answer when the first vendor says it limits the rate, is overloaded or has a server error, is asked again, and then goes silent, drops the connection or refuses the request for another reason. The chat now asks the other vendor, as it did in 1.9.0, and as it does when the message ends on the first kind of error. With `--max-retries` the number is the limit for both vendors together: the chat no longer starts a new count when it changes vendor. The last of these requests goes to the other vendor when the first one is in trouble: with `--max-retries 1` a single 503 is enough to change vendor, and the answer then depends on the other vendor. With `--max-retries 0` the message is sent once. When a vendor refuses the key, that request does not count, once for each vendor, so the chat can still go back to the first vendor. The question before a chat leaves a subscription for a paid route, offline mode and a company's list of allowed vendors apply as before.

After a rate limit the chat now asks the first vendor up to three more times, for a few seconds, before it changes to the other one. 1.9.0 changed at once, so the answer of the other vendor can come a little later than before.
