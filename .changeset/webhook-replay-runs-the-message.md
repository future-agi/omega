---
"@omega/gateway": minor
---

Fixed: `replayWebhookDeadLetter` runs the message again and sends its reply. It runs the whole turn, tools included, also when only sending the reply had failed. When the platform gives its messages an id, as Slack, Telegram and WhatsApp do, the runner took the replay for a duplicate: nothing was sent, but the entry was marked `replayed`. It is now marked only when the reply is out, or when the turn had nothing to say. If the sender is denied without a reply, `ok` is false and the entry stays. An entry that was replayed is not run again, and two replays at the same time send one reply.

`GatewayRunner.handle` has a new option for this: `again: true` runs a message that ran before.

Upgrade: nothing to change. A `GatewayRunner` of your own has to honour `again`; if it answers `duplicate`, the replay now reports `ok: false`.
