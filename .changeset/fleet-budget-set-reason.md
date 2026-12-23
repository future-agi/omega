---
"@omega/cli": patch
---

Fixed: `omega fleet budget set` prints the server's reason and exits with 1, as `budget get` does, when the current limits cannot be read. It printed only its usage line and exited with 2, as if the command were typed wrongly. A limit that is not a number, such as `--daily-usd abc`, is now refused by name before anything is sent; it was sent as `null`, which clears the limit. `--cap-id` with `--limit-micros` but without `--expected-revision` also stops when the current limits cannot be read; it was sent without a revision. Give `--expected-revision` to send it without reading first. `omega fleet trigger rotate --grace-seconds` refuses such a value too.
