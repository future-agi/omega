---
name: refunds
description: Decide refund requests under the store's refund policy.
version: 1.2.0
triggers: [refund, money back]
allowed-tools:
  - lookup_order
---
# Refunds

Refund an order within 30 days of delivery. After 30 days, offer store credit instead.
Never refund more than the order total, and quote the order id in every answer.
