---
"@omega/cli": patch
---

Fixed: Review queues in Omega Studio.

- **Start reviewing** on the Runs page and **Open the full run** in a review did nothing when no agent's page was open. Both work now. The full run opens over the review, which keeps the run and the note already typed.
- A run that still waits for an approval could be reviewed with the customer's question shown as its answer. Runs that have not ended are left out when you add runs to a queue, and the page says how many. One that is in a queue all the same shows that it has no answer yet, takes no rating, and has **Look again**.
- When several people review one queue, its counts include what the others have done, and each reviewed run says who reviewed it.
- A rating given or removed in the run record shows at once under the answer.
- A queue name that is not allowed is refused with the rule for names.
