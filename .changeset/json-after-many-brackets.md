---
"@omega/core": patch
---

Fixed: JSON is found in a model's answer also when many short brackets come before it, such as the citation marks `[1]` and `[2]`. `jsonParser` and `runJson` with a schema, the metadata extractors and the knowledge graph index stopped at a fixed number of brackets, so they missed the JSON after them. Thanks to Mukulyadav2004, who found it, and yuga-hashimoto, who sent a repair.
