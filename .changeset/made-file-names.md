---
"@omega/core": patch
---

Fixed: the file name of a made document, sheet, slide deck, chart, report, site or app keeps the letters of every language. A title in Japanese, Hindi or Arabic gave `sheet.xlsx` or `document.md`, and "Übersicht" lost its first letter. The CSV and picture buttons inside a made page use the same names. A title that is a device name on Windows, such as "CON", gives `con-sheet.xlsx`, which Windows can save.

Upgrade: a title in Latin letters without accents keeps its file name. If your server puts `filename` into a `Content-Disposition` header, use the header form for other letters: `attachment; filename="download.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`. A header does not take them as they are.
