---
"@omega/cli": patch
---

Changed: the rules about models and sign-ins in the managed settings (`models` and `auth`) now also hold for a chat that is already running. Before, it went on with the model it had started with until it was closed. Now nothing is sent to a model that the rules do not allow any more: the chat names the rule, and the message stays in the message box, so that you can send it after `/model` has chosen a permitted model. The settings file is read again only after it has changed. While it cannot be read, a running chat keeps the rules it read last and says so.

Upgrade: open chats follow a change of these rules from their next message on. A script that sends several messages to one chat then gets the refusal for each of them, and exit code 1.
