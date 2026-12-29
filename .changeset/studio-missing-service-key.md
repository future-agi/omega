---
"@omega/studio-ui": patch
---

Fixed: when a step did not find the key of another service, such as a search, its card in Studio names that key and how a LangGraph graph gets it. It asked for the model's key before. Where a step cannot be retried, the card says to run it again from the start, no longer to press **Retry this step**.
