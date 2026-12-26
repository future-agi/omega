---
"@omega/cli": patch
---

Fixed: after an order such as "send one mail to every customer in customers.txt" Omega could ask in words "Sending email is an external action, shall I send all 26?", although you had just said so. What you order is done; where a yes is due, the question with Yes and No comes as before. Omega still asks when neither your order nor your files tell what is meant: to whom, what about, which of two old branches; and when the order does not fit together, such as a weekday that is not that date.
