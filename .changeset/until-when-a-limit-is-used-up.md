---
"@omega/cli": patch
---

Fixed: when the limit of your plan or your key is used up and the provider says until when, the chat tells you in your own time, such as "used up until 15:09", and what you can do: choose another model with `/model`, or send the message again then. Before, it gave the time in UTC, and could tell you to wait a minute when it was hours.
