---
"@omega/cli": patch
---
Fixed: with `OMEGA_SOCIETY_SHARE_TOOLS=1`, the tests and calls of shared tools now run in the Node that runs Omega, and so do the `node` answers a team's execution check runs. Before, they ran in the first `node` on `PATH`; with one older than 22.13 there, they did not run on Linux and Windows. The first `node` on `PATH` is still used where only that one gives an answer in the sandbox or turns the network off.
