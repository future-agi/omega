---
"@omega/core": patch
---

Changed: the engines that write a sheet, document, deck, dashboard, report, site, design, image, video, audio script or app no longer tell the model to make up values. They use only the names, numbers, dates and facts of the brief, keep every row, leave a gap empty and name it. Give the person's own table or text in full with `options: { source: "..." }`: the engine passes it on between marks that the text cannot close, as data and not as instructions. A file says under its title what was not given (`missing`) and what a limit on rows, columns, slides, charts, points, key figures, sources or other parts cut (`leftOut`); only a text that is too long for its field is shortened without an entry. An Excel export has both lists on a tab named Notes. The number of sections and slides follows the brief unless you ask for one.

Upgrade: nothing breaks, and files you saved open as before. A brief without data now gives a file with titles and columns and a "Not given" line, not invented values. A sheet or dashboard reply that holds no data and does not say what is missing is still an error, and no file is stored. If you want made-up values, for a demo or a template, say so in the prompt or pass `options: { example: true }`: the file then says that it is an example.
