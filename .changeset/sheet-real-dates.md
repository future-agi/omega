---
"@omega/core": patch
---

Fixed: a date column in a sheet holds real dates in the XLSX file, so Excel can sort them, filter them and count with them. They are shown as they were written: `2025-04-03`, `3 April 2025`, `31.12.2025`. A date that can mean two days, such as `03/04/2025`, stays text. A formula over dates works: `=A2+30` gives a day.

Upgrade: nothing to do. Write a date as `2025-04-03` to be sure that it becomes a real date.
