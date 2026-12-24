---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the fixed part of a chat request is smaller than in 1.9.0 again. The descriptions of the built-in file, shell, search and web tools had grown; they now state the same rules in fewer words, so every request to the model carries about 700 tokens less. Tool names, inputs and results are unchanged.
