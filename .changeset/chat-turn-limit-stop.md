---
"@omega/cli": patch
---

Fixed: when a turn of a line-mode or one-shot `omega chat` uses every round `--max-turns` allows and the model still calls tools instead of answering, the failure now says so and names the flag, instead of "Turn failed. Details withheld." When stdout is not a terminal, stdout keeps the text of 1.9.0 and stderr says it. A `--json` record keeps the `error` of 1.9.0 too, and has the reason in a new field, `noAnswer` (`kind`, `detail` and `fix`).
