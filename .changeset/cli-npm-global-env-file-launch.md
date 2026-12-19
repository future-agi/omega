---
"@omega/cli": patch
---

Fixed: Load leading `--env-file`, `--env-file=<path>`, `--env-file-if-exists`, and `--env-file-if-exists=<path>` flags in the CLI launcher (`omega-launch.cjs` and `bin/omega.mjs`) with Node `--env-file` precedence without clobbering existing `process.env` entries, keeping `#!/usr/bin/env node` intact for Windows `cmd-shim` and Alpine/BusyBox portability while preserving subcommand-scoped `--env-file` arguments.
