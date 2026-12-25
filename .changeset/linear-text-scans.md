---
"@omega/cli": patch
"@omega/memory": patch
---

Fixed: three text scans now take time linear in the text's length, with the same results as before: the joined identifiers a memory recall looks for in its query (`run-2024.04`, `sess_ab12:cd`), the lead words ("so", "please", "tell") the answer-support gates set aside at the start of a sentence, and the internal frames `--debug` hides from an error's stack. Before, a long run of letters with no joiner after it in a recall query, a long run of spaces and line breaks in a question, or a stack line with many "(" in it made the time grow with the square of its length: on our test machine, 100,000 such characters took 2 to 7 seconds. Now each takes under half a millisecond.
