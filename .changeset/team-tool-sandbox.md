---
"@omega/cli": patch
---
Changed: a tool your team wrote in the full-screen terminal now runs in the Node that runs Omega, whatever `node` is first on `PATH`, and under the same shell confinement and network as the commands chat runs. Before, it ran in the first `node` on `PATH`; with one older than 22.13 there, a call ran without Node's permission model, so it could write files, read outside the project and start programs. Where Node cannot confine a call, the tool does not run and the error says so.
Upgrade: if a tool your team wrote needs an older Node, or writes files or starts programs, do that step with chat's own shell and file tools instead. If you turned the network off or limited it for chat's commands, these tools are limited the same way; on a computer that cannot enforce that limit, the tool does not run and the error says why.
