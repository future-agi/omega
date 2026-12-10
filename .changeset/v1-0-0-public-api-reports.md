---
"@omega/agent-harness": minor
"@omega/browser-tools-provider": minor
"@omega/core": major
"@omega/gateway": minor
"@omega/memory": minor
"@omega/sandbox-hosted-provider": minor
"@omega/sdk": major
"@omega/studio-protocol": minor
---

Breaking: align committed API reports with the v1.0.0 public declarations, including `FleetClient`, `RemoteAgentClient.memory` and `RemoteAgentClient.fleet`, new memory entry points (`barmem`, `dreaming`, `living`, `multimodal`), and updated `ModelLimits` and `TraceEventKind` declarations.

Upgrade: add `memory` and `fleet` properties to any custom `RemoteAgentClient` test double and compile against the v1.0.0 type declarations.
