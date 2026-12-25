---
"@omega/core": patch
---

Fixed: a text in a sheet that begins with `=`, such as `=== Total ===`, stays that text in the preview and in the XLSX and CSV files. Before, it was shown as `#ERR!` or lost. Functions that send data out of a file, such as WEBSERVICE and HYPERLINK, are written as text and never as a formula. The CSV button in the page now puts an apostrophe before a text that a spreadsheet would run as a formula, as the CSV export does.

Upgrade: a formula with a bracket or an argument too many, such as `=SUM(B2:B3))` or `=ROUND(A2,1,1)`, showed a number in the preview and is a text now, because no spreadsheet program computes it. Write it without the part too many. To keep a text that reads as a formula, such as `=1+1`, write it with a leading apostrophe in the cell: `'=1+1`.
