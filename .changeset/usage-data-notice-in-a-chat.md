---
"@omega/cli": patch
---

Fixed: the notice about usage data now stands on the first screen of a chat. `omega chat` did not show it before. The command line and the chat send no usage or crash data until the notice has been shown. Studio and the agent server have their own setting, see the telemetry reference.

Upgrade: nothing to do. A home that has only been used for chats sees the notice once.
