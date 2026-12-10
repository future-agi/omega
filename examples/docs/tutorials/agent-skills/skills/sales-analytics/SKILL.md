---
name: sales-analytics
description: Business rules for questions about the shop's orders, sales and revenue.
version: 1.0.0
triggers: [revenue, sales, orders]
allowed-tools: [run_sql]
license: Apache-2.0
---
# Sales analytics

The shop's orders are in one table, `orders`:

- `total_cents` is the order total in cents. Divide by 100 for dollars.
- `status` is `paid`, `refunded` or `cancelled`.
- `placed_on` is the order date, as `YYYY-MM-DD`.

Revenue is the sum of `total_cents` over paid orders only. Refunded and cancelled orders are not
revenue, but they are still orders: count every order when asked how many there were.
