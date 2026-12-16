---
"@omega/cli": minor
"@omega/core": minor
"@omega/sdk": minor
"@omega/memory": minor
"@omega/agent-harness": minor
"@omega/gateway": minor
"@omega/studio": minor
"@omega/agent-server": minor
"@omega/computer-use-provider": minor
"@omega/langchain-adapter": minor
"@omega/hub": minor
"@omega/bridge-runtime-node": minor
"@omega/studio-adapter-bridge": minor
"@omega/studio-protocol": minor
"@omega/studio-ui": minor
"@omega/studio-adapter-omega-agents": minor
"@omega/bench": minor
"@omega/browser-tools-provider": minor
"@omega/code-worker-adapter": minor
"@omega/model-provider-adapter": minor
"@omega/model-chat-provider": minor
"@omega/model-response-provider": minor
"@omega/realtime-adapter": minor
"@omega/realtime-room-provider": minor
"@omega/realtime-web-provider": minor
"@omega/realtime-telephony-provider": minor
"@omega/robotics-adapter": minor
"@omega/robotics-ros2-provider": minor
"@omega/sandbox-hosted-provider": minor
"@omega/workflow-runtime-adapter": minor
"@omega/workflow-local-provider": minor
"@omega/workflow-graph-provider": minor
---

Added: Promote all 7 remaining public OSS packages (`@omega/studio`, `@omega/agent-server`, `@omega/computer-use-provider`, `@omega/langchain-adapter`, `@omega/hub`, `@omega/bridge-runtime-node`, `@omega/studio-adapter-bridge`) into the npm publish set, add rich npm searchability metadata (`keywords`, `description`, `homepage`, `repository`, `bugs`, and `README.md`) across all 32 publishable packages, and add a `default` export condition on staged libraries for Node 22+ CommonJS `require()` interoperability.
