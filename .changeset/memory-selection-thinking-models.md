---
"@omega/core": patch
---

Fixed: with a Claude model that thinks by default (Claude 5 and later), the call that selects memories for a message is no longer sent twice when the model's thinking uses up the first, small output limit. It gets the larger limit at once. A run with a spend budget keeps the small limit first, because a failed call is charged its whole limit there.
