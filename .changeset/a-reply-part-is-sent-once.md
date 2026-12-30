---
"@omega/gateway": minor
---

Changed: A reply that a crash or a lost connection cuts off goes on with the parts that are left, and no part is sent twice. When a part may be missing, one line tells the sender. New: `GatewayReplyRecord`, `DeliverStreamingOptions.resume`, `DeliveryResult.left`, `SendResult.unanswered`, and `reply` and `keepReply` of `GatewayDedupeStore`.
