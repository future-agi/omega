---
"@omega/core": patch
---

Changed: a research report lists a source only when its link or its title is in the prompt or in `options.source`. The model often named reports and links that do not exist. Such a source is now taken out, also from the text, and the report says how many were left out. When no source is left, the report says that none was given.

Upgrade: to have sources cited, put their titles and links, or the text of the pages, into the prompt or into `options: { source: "..." }`. A report with `example: true`, and a report that your own code writes, keep every source.
