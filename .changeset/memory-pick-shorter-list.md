---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---

Fixed: choosing memories for a turn costs less in a long line-mode chat. Before each turn a model picks from a list of saved memories. A long message that chat keeps only in part went onto that list whole; it is now shown as the sentences that match the question, as a long message always was. And when episodes, tasks and playbooks had taken the places of facts, the search that then looks for the facts still listed them for the model, although it drops them afterwards; it now lists only the facts. In our 20-turn test chat the text of these calls got about two thirds shorter.
