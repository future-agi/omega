---
"@omega/cli": patch
---

Fixed: Bound long-running TUI memory growth by releasing AsyncLocalStorage turn closures, FIFO-capping CardFacts/WordsRead/ChatLines/RedactionMemo/RecordParts/undo stacks, detaching V8 SlicedString diff parents, dropping redundant in-RAM disk-backed step outputs, and using WeakRef-backed scroll height caches (-76% RSS growth and -83% heap slope over 100 turns).
