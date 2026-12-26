---
"@omega/cli": patch
---

Fixed: `omega chat --max-budget-usd <n>` with a model whose price Omega does not know says so in one sentence ("There is no price for house-1, so a cost limit cannot hold.") and what to do. In the full-screen chat it said that the cause was not one it recognises. You can give the price now: `omega models edit <model> --provider <provider> --input-price <usd> --output-price <usd>`, in US dollars for 1 million tokens. It counts for the limit and for `/cost` where Omega's own list has no price for the model, also at a provider that you added yourself; a price of 0 counts for neither, because a limit would never be reached; a price in the file of a project does not count for them. And `/model` starts a full-screen chat whose start was refused, with the model you choose; before, it said that the chat never started.
