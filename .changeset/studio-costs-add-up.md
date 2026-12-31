---
"@omega/studio": patch
"@omega/studio-protocol": patch
"@omega/studio-ui": patch
---

Fixed: in Omega Studio, where costs and tokens are shown:

- When an agent asks another agent, Studio counts what the other one used. The line under the answer says it after the turn's own numbers ("with asked agents: 4 model calls, 2737 tokens, $0.0099"), and Monitor's tokens, cost and models include it. Before, the calls of asked agents were in no total, so the shown cost was too low.
- **Set a price** takes a decimal comma: 2,5 is saved as 2.5. It was saved as 25. A rate that can be read two ways, like 1,000, is not saved; the page says how to write each.
- The cost of one model call, where the page shows how it was worked out, has all its digits, so the sum adds up.
- Monitor says how many of its tokens are input, output and thinking when a model reported thinking tokens. The total was higher than input and output together, and nothing said why.
