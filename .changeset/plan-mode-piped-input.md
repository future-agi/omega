---
"@omega/cli": patch
---
Fixed: in piped input and with a prompt argument, plan mode (`/mode plan`, or `permissionMode` in the config) no longer writes each answer to a file in `.omega/plans`, and no longer sends that answer to the model a second time with the next message. An answer to a message typed at a terminal is still kept as the session's plan.
