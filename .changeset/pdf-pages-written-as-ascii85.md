---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `extract_pdf` and the PDF loader read pages whose content is written as ASCII85 or hexadecimal text, alone or around DEFLATE, the way many report tools write it.
