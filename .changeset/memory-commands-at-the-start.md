---
"@omega/cli": patch
---

Fixed: `/remember`, `/memory`, `/recall` and `/forget` sent while the full-screen chat starts, as in `omega chat --tui "/remember the build uses pnpm"`, now wait until the memory is open. Before, such a command was lost, or the chat answered that there is no memory.
