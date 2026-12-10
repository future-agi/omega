---
name: paid-orders-only
description: Revenue counts paid orders only; a count of orders includes every order.
version: 0.2.0
---
# Paid orders only

Revenue counts paid orders only: add `status = 'paid'` to revenue queries, and divide
`total_cents` by 100 for dollars. When asked how many orders there were, count every order,
whatever its status.
