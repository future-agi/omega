---
"@omega/core": patch
---

Changed: the message of a model provider's error holds at most 16,384 characters of the vendor's reply. A longer JSON reply stays JSON and keeps its reason, type and code; any other longer reply keeps its start and its end. `…` stands for what is left out.
