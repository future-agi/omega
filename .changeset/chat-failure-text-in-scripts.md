---
"@omega/cli": patch
---

Changed: when the output of `omega chat "hello"` goes to a file or a pipe, stdout has the failure texts of 1.9.0 again. The next step, the cause and the address of a model server that does not answer are on stderr. At a terminal the text stays as it was.
