---
"@omega/memory": patch
"@omega/core": patch
---

Fixed: loading the pages of a website or a sitemap leaves more time for other work. A crawl and a sitemap now read the first 512 KiB of a robots.txt. A crawl passes over addresses of more than 8,192 characters and takes up to 4,000,000 characters of addresses from one page; its log names what was left out.

Upgrade: nothing to do.
