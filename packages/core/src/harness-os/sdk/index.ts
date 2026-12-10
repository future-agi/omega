// Omega Agent Harness OS - SDK public surface (Phase 8).
//
// The `define*` developer framework over the durable runtime. One import gives a
// developer everything from a one-file agent to a governed society:
//
//   import { defineHarness } from "@omega/core";
//   const harness = await defineHarness({ name: "demo", rootDir }).start();
//   const agent = harness.defineAgentProcess({ name: "worker", main: async (ctx) => { ... } });
//   await agent.start();
//
// Re-exported by the stable shim `../../harness-os-sdk.ts` and, in turn, the
// package `index.ts`. Behavior lives in the sibling define-* files; this file is
// only the surface.

export { defineHarness } from "./define-harness.js";
export { runGovernedCommand, type RunGovernedCommandDeps } from "./run-governed-command.js";
export { defineAgentProcess, type DefineAgentProcessDeps } from "./define-agent-process.js";
export { defineSociety, type DefineSocietyDeps } from "./define-society.js";
export { defineMemoryView, type DefineMemoryViewDeps } from "./define-memory-view.js";
export { toManagedAgentSpec } from "./graduate.js";
// NOTE: `defineTool` / `defineSkill` are HANDLE METHODS only (`harness.defineTool` / `harness.defineSkill`).
// They are deliberately NOT re-exported as top-level values: bare `defineTool`/`defineSkill` already exist
// in `tools.ts`/`skills.ts`, and a second barrel export would collide on declaration emit (TS2308). The
// bound implementations are imported directly by `define-harness.ts`.
export { HarnessSdkError, isHarnessSdkError, type HarnessSdkErrorCode } from "./errors.js";
export {
  createProcessStopSignals,
  stopOfTransition,
  type AgentProcessStop,
  type AgentProcessStopCode,
  type ProcessStopSignals,
  type ProcessStopWatch
} from "./process-stop.js";
export {
  isSandboxProvider,
  promoteReceipt,
  requireArtifacts,
  resolveBudget,
  resolveSandboxProvider,
  toAntiTheaterPolicy,
  validateConfig,
  verifyCommand,
  type PromoteReceiptArgs,
  type VerifyCommandArgs
} from "./internal.js";
export type {
  SdkAgentMemoryContext,
  AgentProcessContext,
  AgentProcessDefinition,
  AgentProcessHandle,
  AgentProcessMain,
  AgentProcessResult,
  AgentVerifyInput,
  ContainerSandboxOptions,
  GovernedCommandResult,
  GovernedCommandSpec,
  HarnessBudgetDefaults,
  HarnessConfig,
  HarnessDefinition,
  HarnessHandle,
  GraduationOptions,
  HarnessPromotionPolicy,
  HarnessSandboxKind,
  MemoryView,
  MemoryViewConfig,
  SdkToolDefinition,
  SkillAdmissionResult,
  SkillDefinition,
  SkillHandle,
  SocietyDefinition,
  SocietyHandle,
  SocietyMemberDefinition,
  ToolCallContext,
  ToolHandle,
  ToolProbeEnv
} from "./types.js";
// NOTE: the SDK's `ToolDefinition` is intentionally not re-exported here — `types.ts` already exports a
// `ToolDefinition` (the model-tool shape), and a second barrel export collides on declaration emit. A
// developer passes a `ToolDefinition` literal to `harness.defineTool(...)` (inferred), and holds the
// returned `ToolHandle`; the type is reachable via the sdk `types.js` module for those who name it.
