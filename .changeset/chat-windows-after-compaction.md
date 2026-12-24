---
"@omega/cli": patch
---

Fixed: with a session open in several `omega chat` windows, a compaction or a rewind in one of them no longer makes a saved turn appear twice, brings back a turn that another window removed, or separates a question from its answer. When several questions have exactly the same text, one of them can in rare cases still be saved beside another answer or be left out; no answer is lost. When one window compacts a question that another window is still answering, that answer is saved without the question, which is then part of the summary.
