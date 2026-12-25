---
"@omega/cli": patch
---

Fixed: without a saved default provider, `omega chat --model auto` starts with the first saved provider that the managed settings permit, or else with the first permitted key variable. When a key variable comes in because the settings permit none of the saved providers, a line says so. Before, Omega took the first provider it found, also when the settings did not permit it, and could then refuse to start although another was there.
