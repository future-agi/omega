/**
 * {@link createComputerUseAgent}: a runnable agent that operates a sandboxed desktop. It composes the
 * desktop (a {@link DockerDesktop} unless you pass your own), the controller (policy, record,
 * take-over), the computer tools, and both gates, and wires all of them into every `run`.
 */
import {
  composePreActionAuthorizers,
  runAgent,
  type DefineAgentOptions,
  type OmegaPreActionAuthorizer,
  type OmegaRunValue,
  type RunAgentOptions,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";

import { ComputerUseController } from "./controller.js";
import type { ComputerDesktop, ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop, type DockerDesktopOptions } from "./docker-desktop.js";
import { createComputerUseApprovalHandler, createComputerUseAuthorizer } from "./governance.js";
import type { ComputerUsePolicy } from "./policy.js";
import type { ComputerUseSessionRecord } from "./session-record.js";
import { createComputerUseTools, type ComputerUseToolsOptions } from "./tools.js";

/** The protocol tag of a computer-use agent. */
export const OMEGA_COMPUTER_USE_AGENT_PROTOCOL = "omega-computer-use-agent/v1" as const;

const DEFAULT_INSTRUCTIONS = [
  "You operate a Linux desktop through screenshots, the mouse and the keyboard.",
  "Start with computer_screenshot. Each action returns a new screenshot; look at it before the next action.",
  "Click a text field before typing into it. Use computer_key for Return, Tab and shortcuts.",
  "Some actions need a person's approval and may be refused; a refusal says why. Do not retry a refused action unchanged.",
  "When the task is done, say plainly what you did and what you saw."
].join(" ");

/** Options for {@link createComputerUseAgent}. */
export interface ComputerUseAgentOptions {
  /** The model id, such as `vertex:gemini-3.5-flash`. It must read images from tool results. */
  readonly model: string;
  /** A desktop of your own, or options for the {@link DockerDesktop} the agent creates. @default a new DockerDesktop */
  readonly desktop?: ComputerDesktop | DockerDesktopOptions;
  /** How actions are governed. @default threshold "high", no approver, every desktop app allowed */
  readonly policy?: ComputerUsePolicy;
  /** Where events go. @default a new in-memory record */
  readonly record?: ComputerUseSessionRecord;
  /** How the tools speak coordinates, the image detail they send, and `extendedTools` (default on; `false` leaves out zoom, hold key and cursor position). Gemini models default to `coordinates: "normalized"` (0-999); other models to pixels. */
  readonly tools?: ComputerUseToolsOptions;
  /** Wait after each action before its screenshot, in milliseconds. @default 400 */
  readonly settleMs?: number;
  readonly id?: string;
  readonly name?: string;
  /** Replaces the default instructions. */
  readonly instructions?: string;
}

/**
 * Options for {@link ComputerUseAgent.run}: `runAgent`'s options except `tools` and
 * `preActionAuthorizer`. An `approveTool` passed here is asked only about calls the computer-use
 * policy approved, so it can refuse more but never approve what the policy refused.
 */
export type ComputerUseRunOptions = Omit<RunAgentOptions, "tools" | "preActionAuthorizer"> & {
  /** Another authorizer AND-composed with the computer-use authorizer. */
  readonly extraAuthorizer?: OmegaPreActionAuthorizer;
};

/** A runnable computer-use agent. */
export interface ComputerUseAgent {
  readonly protocol: typeof OMEGA_COMPUTER_USE_AGENT_PROTOCOL;
  readonly agent: DefineAgentOptions;
  readonly tools: readonly ToolDefinition[];
  readonly controller: ComputerUseController;
  readonly record: ComputerUseSessionRecord;
  readonly approveTool: ToolApprovalHandler;
  readonly authorizer: OmegaPreActionAuthorizer;
  /** Starts the desktop. `run` starts it too. */
  start(): Promise<void>;
  /** Runs the agent on a task with both gates wired in. */
  run(input: OmegaRunValue, options?: ComputerUseRunOptions): ReturnType<typeof runAgent>;
  /** Hands the desktop to a person; the agent is blind until {@link handBack}. */
  takeOver(reason?: string): Promise<{ readonly viewer?: ComputerViewerEndpoint }>;
  /** Hands the desktop back to the agent. */
  handBack(note?: string): Promise<void>;
  /** Stops and removes the desktop. */
  close(): Promise<void>;
}

/** Builds a computer-use agent. Nothing starts until `start` or the first `run`. */
export function createComputerUseAgent(options: ComputerUseAgentOptions): ComputerUseAgent {
  const desktopOption = ownOption(options, "desktop"), desktop = isDesktop(desktopOption) ? desktopOption : new DockerDesktop(desktopOption ?? {}); // as the options hold it (own-options.ts): an inherited desktop or DockerDesktop options never size the container (PPOLL-DOCKER-DEFAULTS)
  const controller = new ComputerUseController({
    desktop,
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.record !== undefined ? { record: options.record } : {}),
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {})
  });
  // Gemini models click on a 0-999 grid whatever a tool description says, so they get that grid by default.
  const geminiGrid = /^(?:vertex|google|gemini):/.test(options.model) && /gemini/i.test(options.model);
  const tools = createComputerUseTools(controller, {
    ...(geminiGrid ? { coordinates: "normalized" as const } : {}),
    ...(options.tools ?? {})
  });
  const approveTool = createComputerUseApprovalHandler(controller);
  const authorizer = createComputerUseAuthorizer(controller);
  const agent: DefineAgentOptions = {
    id: options.id ?? "computer-use-agent",
    name: options.name ?? "Computer Use Agent",
    instructions: options.instructions ?? DEFAULT_INSTRUCTIONS,
    model: options.model,
    tools: tools.map((tool) => tool.name)
  };
  return {
    protocol: OMEGA_COMPUTER_USE_AGENT_PROTOCOL,
    agent,
    tools,
    controller,
    record: controller.record,
    approveTool,
    authorizer,
    start: () => controller.start(),
    async run(input, runOptions = {}) {
      const { extraAuthorizer, approveTool: callerApproveTool, ...rest } = runOptions;
      assertModelSeesScreenshots(options.model, rest.providers);
      assertBudgetHoldsAScreenshot(rest.toolMediaBudget);
      await controller.start();
      return runAgent(agent, input, {
        ...rest,
        tools,
        approveTool: callerApproveTool === undefined ? approveTool : andApprovals(controller, approveTool, callerApproveTool),
        preActionAuthorizer: extraAuthorizer === undefined ? authorizer : composePreActionAuthorizers(authorizer, extraAuthorizer)
      });
    },
    takeOver: (reason) => controller.startTakeover(reason),
    handBack: (note) => controller.endTakeover(note),
    close: () => controller.stop()
  };
}

/**
 * Refuses a run whose model provider drops the images a tool returns: the agent would click and type
 * without ever seeing the screen. Checked only when `providers` holds the agent's model; a model the
 * runtime resolves by itself is not checked here, and the desktop starts before it is resolved.
 */
function assertModelSeesScreenshots(model: string, providers: RunAgentOptions["providers"]): void {
  const provider = providers === undefined
    ? undefined
    : "has" in providers
      ? (providers.has(model) ? providers.get(model) : undefined)
      : providers.find((candidate) => candidate.id === model);
  if (provider === undefined || (provider.toolResultMedia ?? []).includes("image")) return;
  throw new Error(
    `the model provider '${model}' drops images a tool returns, so the agent would act blind. ` +
      "Use a vision model whose provider carries tool-result images (toolResultMedia includes \"image\"): " +
      "the anthropic: and openai: providers do, and so do Gemini on google: or gemini: and createVertexGeminiProvider; " +
      "an openai-compatible: route does when built with toolResultImageBridge: \"user-message\"."
  );
}

/**
 * Refuses a `toolMediaBudget` that holds no screenshot at all (0 parts or 0 bytes): the first one would
 * be left out, and every later action refused as blind. Smaller budgets are fine: older screenshots
 * leave the model's view to make room for the newest.
 */
function assertBudgetHoldsAScreenshot(budget: RunAgentOptions["toolMediaBudget"]): void {
  const empty = (["maxParts", "maxEncodedBytes"] as const).find((field) => budget?.[field] === 0);
  if (empty === undefined) return;
  throw new Error(
    `toolMediaBudget.${empty} is 0, so no screenshot could reach the model and the agent would act blind. ` +
      "Leave toolMediaBudget out (the newest 16 screenshots stay in view) or give it room for at least one screenshot, " +
      "such as { maxParts: 4 }."
  );
}

function isDesktop(value: ComputerUseAgentOptions["desktop"]): value is ComputerDesktop {
  return value !== undefined && typeof (value as ComputerDesktop).screenshot === "function";
}

function andApprovals(controller: ComputerUseController, policy: ToolApprovalHandler, caller: ToolApprovalHandler): ToolApprovalHandler {
  return async (request, context) => {
    const first = await policy(request, context);
    if (!first.approved) return first;
    const second = await caller(request, context);
    if (approvalAnswer(second.approved) === "yes") return { ...second, reason: second.reason ?? first.reason ?? "approved" };
    const reason = second.reason ?? "refused by the caller's approveTool";
    controller.forgetApprovedCall(request.callId);
    controller.recordRefusedCall(request.toolName, request.arguments, reason);
    return { ...second, reason };
  };
}

// PPOLL-DOCKER-DEFAULTS: `desktop` is read by core's `ownField` rule (own-options.ts), held by the
// options themselves or through their own class or base object; a Proxy is read through descriptors, not its get trap.
// Imports are hoisted; this one sits here so the change leaves every cited line above where it was.
import { ownOption } from "./own-options.js"; import { approvalAnswer } from "./approval-answer.js";
