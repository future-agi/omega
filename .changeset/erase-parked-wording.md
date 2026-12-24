---
"@omega/cli": patch
---

Fixed: `omega memory erase` no longer says that a parked record holds a copy of the erased text. A parked record is listed without its text, so the command now says that it may hold one, in the output and in the receipt, and `--json` names these records under `recheck.parked`. The receipt still reads `verified=false` and the command still exits 3. The search for copies after a large erase is faster.
