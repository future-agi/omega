---
"@omega/cli": patch
---
Fixed: when a command ran and the sandbox then found a change to a protected path, the card now says that the command ran and that its other changes stay. It used to say that the command did not run and that nothing was changed. The code of the card is `TUI-TOOL-014`.

A card or a note says that a tool did not run only when Omega stopped the call itself. An error text from an MCP server or another tool no longer has that effect, whatever its words are.
