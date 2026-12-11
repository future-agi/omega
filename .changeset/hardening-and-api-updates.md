---
"@omega/agent-harness": minor
"@omega/core": minor
"@omega/memory": minor
"@omega/sandbox-hosted-provider": minor
"@omega/studio-protocol": minor
---

Changed: expanded CLI, studio, memory, harness, and sandbox APIs with security hardening, TLS/URL memory backend options, studio breakpoint controls, model-judge evaluation kinds, optional `baseDir` scoping for agent-spec validation, and longer default model first-byte and stream idle timeouts (`180000` ms).

Upgrade: callers relying on the previous `DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS` (`60000` ms) or `DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS` (`45000` ms) defaults can pass explicit `firstByteTimeoutMs` / `streamIdleTimeoutMs` overrides; all new parameters on `assertAgentSpec`, `parseAgentSpec`, `validateAgentSpec`, `filterPathsByGlob`, `homeCredentialStoreHolding`, `createWebFetchTool`, and `createWebFetchManyTool` are optional and backwards-compatible.

<!-- api-compatible: @omega/core#AgentOrchestrationIssue.code - widened string literal union with new quorum_not_met and operator_approval_missing codes -->
<!-- api-compatible: @omega/core#EvalJudgeKind - widened string literal union with model.judge and model-judge -->
