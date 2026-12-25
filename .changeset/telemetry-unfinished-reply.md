---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a telemetry host that answers but never finishes its reply no longer keeps a program running for several seconds after its work is done. This affected `omega` as the main process of a container, its short-lived background sender, and programs that use the telemetry client of `@omega/core`, such as `omega serve`, Studio and the SDK.

Upgrade: nothing to change in your code. The telemetry client now aborts the request's signal after every reply, once it has read the status; a `fetch` of your own that you pass to it sees that abort.
