---
"@omega/core": minor
---

Changed: the services of a container workspace run on a bridge network of that workspace alone. Before, they shared the default bridge of the host, where the services of other workspaces reached them. With `network: "none"` nothing leads out of that network, and a published port still works. When the network cannot be made, the service does not start.

Fixed: while Omega reads or writes the files of a `DockerSandbox`, the containers of that sandbox stand still, so a command in them cannot exchange a folder in between. After a command, every change of a protected folder is noticed. More forms of a command line are judged as the shell runs them.

Upgrade: the services of one workspace no longer reach each other by their container addresses; use the published port in the record's `ports`. A program on the host that listens on every address is still reached at the bridge's own address.
