---
"@omega/cli": patch
---

Fixed: `omega validate`, `omega run` and the commands below now also read JSON and `.env` files that Windows PowerShell 5.1 writes as UTF-16 (`>` and `Out-File`) or with a byte order mark (`-Encoding UTF8`). Before, `omega validate` and `omega run` refused UTF-16, and `omega prompt`, `omega context`, `omega blueprint`, `omega framework`, `omega model` and `omega release` stopped with `Unexpected token`. A file that is not valid JSON is now reported with its name, the line and column, and what to change there, such as a comma to remove or a `\` to double. The message does not quote the file. `omega memory import --bundle` and `omega deployment check --target` still need UTF-8 without a byte order mark.
