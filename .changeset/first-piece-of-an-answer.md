---
"@omega/cli": patch
---

Fixed: the usage event `tui_turn_completed` now carries `ttft_ms` and `ttft_bucket`, how long the model took to the first piece of its reply. The page about usage data has always named both, and neither was ever sent. A message that ends without an answer sends none. `omega telemetry off` turns usage data off, as before.
