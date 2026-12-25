---
"@omega/core": patch
---

Fixed: a sheet no longer loses the rest of a long table without a word. A sheet holds 10,000 rows and 200 columns in a tab, 50 tabs and 500,000 cells in all (before: 500 rows, 40 columns and 8 tabs). A text longer than the 32,767 characters of an Excel cell is cut in the XLSX file, and its "Notes" tab says which one. When a table is larger, the preview, a "Notes" tab in the XLSX file, the end of the CSV file and `leftOut` in the sheet's spec say what was left out.

Upgrade: nothing to do. Read `spec.leftOut` after making a sheet to see whether something did not fit.
