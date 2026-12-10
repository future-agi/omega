---
name: paid-orders-only
description: A draft rule that reports on paid orders only.
version: 0.1.0
---
# Paid orders only

Only paid orders count. Add `status = 'paid'` to every query, and divide `total_cents` by 100 for
dollars.
