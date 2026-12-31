---
"@omega/studio-protocol": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: Studio's Memory offers a search by meaning only for a store that has an embedder. Any other store compares words, so the choice is called Words there, and the answer to such a search says "Word search". It said "Semantic search" and gave its best hit "100% match", whatever it was: no percentage is shown any more. A run's memory listing carries `semanticSearch: true` when its store can compare meanings.
