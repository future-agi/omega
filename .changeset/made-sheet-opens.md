---
"@omega/core": patch
---

Fixed: an exported XLSX workbook opens in Excel without a repair when two tabs have the same name or the same first 31 letters, when a tab name holds characters that Excel refuses, or when a text holds a control character. The second tab is called, for example, "Sales (2)". Before, a control character made the file unreadable.

Upgrade: nothing to do. A tab keeps its name when Excel accepts it.
