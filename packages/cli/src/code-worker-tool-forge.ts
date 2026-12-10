/**
 * The runtime tool-forge of `omega code-worker` (DEFAULT-ON, off with `--minimal` or `--no-forge-tools`): the
 * EXECUTABLE identify -> create -> use loop. The runtime registers a callable `forge_tool` (model-backed codegen
 * from THIS agent's provider: write code -> run its self-tests out-of-band -> adopt iff they pass) and makes a
 * freshly-forged tool visible and callable the same run.
 *
 * SHARED FORGED-TOOL STORE (society-wide sharing): an explicit `--forged-tool-store <path>` (or
 * OMEGA_FORGED_TOOL_STORE) points every society member at ONE store, so a tool one member forges is recompiled and
 * callable by the others from turn 0. It uses the VERSIONED store (re-reads before each save, so concurrent members
 * never clobber each other, and old versions are retained for rollback). Absent the explicit path, forged tools
 * persist per-mind to <mindDir>/forged-tools.json (single-agent durability).
 *
 * GOVERNED ADMISSION (Phase 9A, DEFAULT-OFF via --forge-governed / OMEGA_FORGE_GOVERNED=1): route a freshly-forged
 * tool's ADOPTION through the ONE promotion kernel (executed empowerment probes -> honest receipt ->
 * decidePromotion -> durable JSONL ledger under the state root -> store-on-promote) instead of the loop's inline
 * gate. Every tool a governed forge attaches then needs approval before each call, teammates' stored tools included
 * (`RuntimeToolForgeOptions.forgedToolApproval`, default `always`), and so does every forge_tool call (the forge has no
 * health ledger, so it cannot repair and the runtime offers no improve_tool) (the approver's `approvalRequired`); `buildCodeWorkerToolForge` returns the approver of those calls
 * (code-worker-forged-tool-approval.ts): only a person at the terminal says yes, and with no terminal or the
 * profile's policy deny they are refused. Flag off => no seam and no approver. Requested-but-no-durable-store => a
 * warning + ungoverned (never a faked in-memory "governed" claim). See chat/forge-governed-wiring.ts.
 */
import {
  FileForgedToolStore,
  RuntimeToolForge,
  VersionedFileForgedToolStore,
  createDiagnoseFromProvider,
  createIterativeCodegenFromProvider,
  type AgentSpec,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { resolveChatForgeGovernedAdmission } from "./chat/forge-governed-wiring.js";
import {
  codeWorkerForgedToolCallPolicy,
  createCodeWorkerForgedToolApprover,
  type CodeWorkerApprovalTerminal
} from "./code-worker-forged-tool-approval.js";
import { chatForgeSandboxOptions } from "./chat/forge-sandbox.js";
import { resolveForgeEmbedder } from "./forge-embedder-consent.js";
import { defaultCodeWorkerApprovalTerminal } from "./code-worker-answer-reader.js";

export interface CodeWorkerToolForgeInput {
  readonly args: readonly string[];
  /** Read for OMEGA_FORGED_TOOL_STORE, OMEGA_FORGE_GOVERNED, and the OMEGA_SEMANTIC_RECALL opt-in and keys of the embedder. */
  readonly env: NodeJS.ProcessEnv;
  readonly provider: ModelProvider;
  readonly agent: AgentSpec;
  /** OMEGA_CODE_WORKER_MIND_DIR when the memory organ is on: the per-mind store and the governed ledger live there. */
  readonly mindDir: string | undefined;
  /** Where the governed-admission notice or warning, and the line for an embedder opt-in it cannot honour, are written. */
  readonly stderr: { write(text: string): unknown };
  /**
   * With --forge-governed, who approves the calls of the tools the forge attaches: the person at the terminal, and
   * the worker profile (its `commandApprovalPolicy.forgedToolCalls`, where deny refuses every call). Defaults: no
   * profile, and `process.stdin` and `process.stdout`; with no terminal the calls are refused.
   */
  readonly approval?: {
    readonly profile?: OmegaTerminalWorkerProfile;
    readonly terminal?: CodeWorkerApprovalTerminal;
    readonly signal?: AbortSignal;
  };
}

/**
 * The forge, and with --forge-governed the approver of the calls of the tools it attaches and of forge_tool and
 * improve_tool (else both undefined): the runtime's `approveTool` and `approvalRequired`.
 */
export interface CodeWorkerToolForgeSetup {
  readonly forge: RuntimeToolForge;
  readonly approveTool: ToolApprovalHandler | undefined;
  readonly approvalRequired: ((tool: ToolDefinition | undefined, call: ToolCall) => string | undefined) | undefined;
}

/** The code-worker's `RuntimeToolForge`, built from its flags as `runCodeWorkerChatRuntime` builds it. */
export function createCodeWorkerToolForge(input: CodeWorkerToolForgeInput): RuntimeToolForge {
  return buildCodeWorkerToolForge(input).forge;
}

/** `createCodeWorkerToolForge`, plus the approver `runCodeWorkerChatRuntime` passes to the runtime (`approveTool`, `approvalRequired`). */
export function buildCodeWorkerToolForge(input: CodeWorkerToolForgeInput): CodeWorkerToolForgeSetup {
  const sharedForgedToolStorePath = (valueAfter(input.args, "--forged-tool-store") ?? input.env.OMEGA_FORGED_TOOL_STORE ?? "").trim();
  const forgedToolStore = sharedForgedToolStorePath.length > 0
    ? new VersionedFileForgedToolStore(sharedForgedToolStorePath)
    : input.mindDir !== undefined && input.mindDir.length > 0
      ? new FileForgedToolStore(`${input.mindDir}/forged-tools.json`)
      : undefined;
  // The forge's SkillLibrary embeds tool descriptions and gaps with a model only under OMEGA_SEMANTIC_RECALL=1, the
  // opt-in of every CLI embedder (a key alone is not consent). Otherwise, and under OMEGA_OFFLINE=1, undefined =>
  // core's built-in character embedder, which sends nothing; an opt-in with no usable provider says so on stderr.
  const forgeEmbedder = resolveForgeEmbedder({ env: input.env, stderr: input.stderr });
  const forgeGoverned = resolveChatForgeGovernedAdmission({
    args: input.args,
    env: input.env,
    forgedToolStore,
    forgedToolStorePath: sharedForgedToolStorePath.length > 0 ? sharedForgedToolStorePath : undefined,
    mindDir: input.mindDir,
    forgedByAgentId: input.agent.id
  });
  const approver = forgeGoverned.governedAdmission === undefined
    ? undefined
    : createCodeWorkerForgedToolApprover({
        policy: codeWorkerForgedToolCallPolicy(input.approval?.profile),
        terminal: input.approval?.terminal ?? defaultCodeWorkerApprovalTerminal(),
        ...(input.approval?.signal !== undefined ? { signal: input.approval.signal } : {})
      });
  if (forgeGoverned.warning !== undefined) {
    input.stderr.write(`⚠️  ${forgeGoverned.warning}\n`);
  } else if (approver !== undefined) {
    input.stderr.write(
      `🔒 --forge-governed: forged-tool adoption is decided by the promotion kernel ` +
        `(empowerment-probed, refusals durable at ${forgeGoverned.ledgerPath}). Every call of a tool this forge attaches, and every forge_tool ` +
        `call (this forge offers no improve_tool), needs approval: ${approver.notice}\n`
    );
  }
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(input.provider, input.agent),
    diagnose: createDiagnoseFromProvider(input.provider, input.agent),
    ...(forgedToolStore !== undefined ? { store: forgedToolStore } : {}),
    ...(forgeEmbedder !== undefined ? { embedder: forgeEmbedder } : {}),
    ...(forgeGoverned.governedAdmission !== undefined ? { governedAdmission: forgeGoverned.governedAdmission } : {}),
    // Governed admission probes a candidate in-process and refuses one it cannot probe, so a governed
    // forge keeps plain bodies in-process until a sandbox-aware probe plan exists.
    ...(forgeGoverned.governedAdmission === undefined ? chatForgeSandboxOptions(input.args) : {})
  });
  return { forge, approveTool: approver?.approveTool, approvalRequired: approver?.approvalRequired };
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}
