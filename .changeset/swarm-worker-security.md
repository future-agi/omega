---
"@omega/core": minor
"@omega/agent-server": minor
---

Added: a program that embeds the swarm hub can guard its workers. `createSwarmSecurity`, passed as `security` to `startLoopbackSwarmHub`, gives each worker its own signed identity from a one-use join token, one stop or pause for an organization, swarm, squad or worker, secrets that end with the worker's lease, tripwires that pause a single worker, and a model relay that keeps the provider keys on the hub and holds each call against its budget. Without it the hub works as before.

In `@omega/core`, `createSwarmSecretBroker` grants a secret to one worker's lease or to a role, and `compileSwarmChannelPolicy` turns a swarm plan into rules for who may message whom. `mesh.channelPolicy` of `runSocietyTree` applies them; without it the mesh stays open.
