---
"@omega/core": patch
---

Changed: a research report lists a source only when its link or its title is in the prompt or in `options.source`. The model often named reports and links that do not exist. Such a source is now taken out, and so is a link in any text of the report whose address was not given: its words stay, the address goes. The report says how many sources and links were left out. A report without any source says so.

Upgrade: to have sources cited, put their titles and links, or the text of the pages, into the prompt or into `options: { source: "..." }`. A web address counts when it starts with `http://`, `https://` or `www.`. A report with `example: true`, and a report that your own code writes, keep every source.
