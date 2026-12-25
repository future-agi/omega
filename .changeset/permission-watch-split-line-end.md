---
"@omega/cli": patch
---

Fixed: `omega permissions watch` shows a request for approval also when the server's stream has CRLF line ends and one read ends between the CR and the LF. It could miss that request without a word: "Permission stream closed after 0 events." and exit code 0. The other commands that read an Omega server's events use the same reader. Thanks to Mukulyadav2004 on GitHub, who found and reported this, and to WTFitsmemyself, who sent the repair.
