---
"@omega/cli": patch
---

Fixed: a benchmark run in Docker could stop with `write EPIPE` when the container was gone while a file was being written into it. The run now goes on and reports what Docker said.
