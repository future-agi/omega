// The page's run options (⋯ > Run options, UX spec §4.14): one concern, pure. They apply to the next run the
// page starts: what to do when its thread is busy, when this page closes, when to start, and when its
// checkpoints are saved. Defaults send nothing, so a run starts exactly as it would without them.

import type {
  StudioMultitaskStrategy, StudioOnDisconnect, StudioDurability, StudioPresetAgentOption, StudioPresetConfig, StudioReasoningEffort, StudioRunPolicy
} from "@omega/studio-protocol/client";
import { STUDIO_MAX_AFTER_SECONDS } from "@omega/studio-protocol/client";

export interface RunOptions {
  /** "" sends nothing for it: the page holds the next turn back while one runs. */
  readonly multitaskStrategy: StudioMultitaskStrategy | "";
  readonly onDisconnect: StudioOnDisconnect;
  /** Seconds to wait before starting; 0 starts at once. */
  readonly afterSeconds: number;
  readonly durability: StudioDurability;
  /** Start the next turn as a new pass seeded with the conversation's saved state; absent means off. */
  readonly fromThreadState?: boolean;
  /** The run's reasoning effort (sent as its `modelSettings.reasoningEffort`); absent sends none. */
  readonly reasoningEffort?: StudioReasoningEffort;
  /** The tracing project (its name) the next runs are recorded into; absent or "" records them in none. */
  readonly project?: string;
}

export const DEFAULT_RUN_OPTIONS: RunOptions = { multitaskStrategy: "", onDisconnect: "continue", afterSeconds: 0, durability: "sync" };

export const MULTITASK_CHOICES: ReadonlyArray<{ readonly value: RunOptions["multitaskStrategy"]; readonly label: string }> = [
  { value: "", label: "Wait until it ends" },
  { value: "reject", label: "Refuse the new turn" },
  { value: "enqueue", label: "Queue the new turn" },
  { value: "interrupt", label: "Cancel the running one" },
  { value: "rollback", label: "Cancel and delete the running one" }
];
/** What the page says on Run beside Stop: the choices that send the next turn while one runs; undefined for those that hold it back. */
export function sendsWhenBusy({ multitaskStrategy }: RunOptions): string | undefined {
  return multitaskStrategy === "" || multitaskStrategy === "reject" ? undefined : MULTITASK_CHOICES.find((item) => item.value === multitaskStrategy)?.label;
}
export const DISCONNECT_CHOICES: ReadonlyArray<{ readonly value: StudioOnDisconnect; readonly label: string }> = [
  { value: "continue", label: "Keep running" },
  { value: "cancel", label: "Cancel the turn" }
];
export const DURABILITY_CHOICES: ReadonlyArray<{ readonly value: StudioDurability; readonly label: string }> = [
  { value: "sync", label: "After every step" },
  { value: "exit", label: "Only when the turn stops" }
];

export const REASONING_EFFORT_LABEL = "Reasoning effort";
export const REASONING_EFFORT_HELP = "Sent as the run's reasoning effort. It overrides the agent's and the provider's. On Claude it turns thinking on: the answer may be longer, and a set temperature is not sent.";
export const REASONING_EFFORT_UNSET = "Not set (agent or provider decides)";
export const REASONING_EFFORT_CHOICES: ReadonlyArray<{ readonly value: StudioReasoningEffort | ""; readonly label: string }> = [
  { value: "", label: REASONING_EFFORT_UNSET },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" }
];

/**
 * The models a run's reasoning effort reaches: those of OpenAI but the ones before it had an effort (GPT-3.5, GPT-4, 4o, 4.1
 * and 4.5) and GPT-5's chat model, and those of Anthropic and Google that think by an effort (Claude 4.6 and newer, Gemini
 * 2.5 and newer). Any other answers such a request with an error. Left out too: Gemini 3 Pro, which has no medium, and Gemini's image and speech models, which have no effort.
 */
const TAKES_EFFORT = /^(?:openai:(?!(?:chat)?gpt-(?:3|4)|gpt-5-chat)|anthropic:claude-(?:(?:opus|sonnet)-4[-.][6-9]|[a-z]+-[5-9])(?!\d)|(?:google|gemini):gemini-(?!3-pro|.*-(?:image|tts|audio))(?:2\.5|[3-9])(?!\d))/;

/**
 * Whether a run on these models sends a reasoning effort that they take.
 * The chosen model decides for the agents Studio can change when there is one; else each of them must be on such a model.
 * The agents a model choice leaves as they are (`fixedModels`, the inline ones) must be on such a model too, since the
 * run's effort reaches every agent run of the attempt.
 */
export function sendsReasoningEffort(chosen: string | undefined, agentModels: readonly string[], fixedModels: readonly string[] = []): boolean {
  const takes = (model: string) => TAKES_EFFORT.test(model);
  return (chosen !== undefined ? takes(chosen) : agentModels.length > 0 && agentModels.every(takes)) && fixedModels.every(takes);
}

/**
 * The models the next run's agents run on: what the assistant sets (for each node, else for the entry's one agent) and the
 * model chosen on the page, in the order the server takes them, else each agent's own. An assistant that sets the entry's
 * model decides over the choice, which is then not sent. An inline agent keeps its own.
 */
export function runningModels(agents: readonly StudioPresetAgentOption[] | undefined, config: StudioPresetConfig | undefined, chosen: string | undefined): string[] {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  const set = config !== undefined && Object.hasOwn(config, "model") ? text(config.model) : undefined;
  if (agents === undefined || agents.length === 0) return [set ?? chosen].filter((model): model is string => model !== undefined);
  const nodes = config !== undefined && Object.hasOwn(config, "nodes") && config.nodes !== undefined ? config.nodes : {};
  const onNode = (agentId: string) => agents.filter((agent) => !agent.inline && agent.agentId === agentId)
    .map(({ nodeId }) => (Object.hasOwn(nodes, nodeId) && Object.hasOwn(nodes[nodeId]!, "model") ? text(nodes[nodeId]!.model) : undefined)).find((model) => model !== undefined);
  return agents.map((agent) => agent.inline ? agent.model
    : set === undefined ? chosen ?? onNode(agent.agentId) ?? agent.model : onNode(agent.agentId) ?? set);
}

/** What a run sends for its effort: the one chosen in Run settings, only where the control is shown; else nothing. */
export function reasoningEffortBody(options: RunOptions, shown: boolean): Record<never, never> | { readonly reasoningEffort: StudioReasoningEffort } {
  return shown && Object.hasOwn(options, "reasoningEffort") && options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {};
}

export const THREAD_STATE_LABEL = "Give the next turn the last turn's results";
export const THREAD_STATE_TITLE = "The next turn starts anew, and its tools find what the last turn's steps returned in context.metadata.threadState.values. The shared state begins from its defaults. The chat must be idle.";

/** Whether the next turn is sent as a saved-state start: chosen in the sheet, and only where the control is offered. */
export function seedsFromThreadState(options: RunOptions, seedable: boolean): boolean {
  return seedable && Object.hasOwn(options, "fromThreadState") && options.fromThreadState === true;
}

/** Where a saved-state start can act: a workflow conversation with a turn (the server refuses stateless runs and agent sessions). */
export function canSeedFromThreadState(input: { readonly threadId: string | undefined; readonly kind: string | undefined; readonly hasTurns: boolean }): boolean {
  return input.threadId !== undefined && input.kind !== undefined && input.kind !== "omega-agent" && input.kind !== "bridge" && input.hasTurns;
}

/** The tracing project the next runs go into (its name), or undefined for none. */
export function runProjectOf(options: RunOptions): string | undefined {
  return Object.hasOwn(options, "project") && options.project !== undefined && options.project !== "" ? options.project : undefined;
}

/** The options with the project set (the name, or none for ""): the project key is absent when there is none. */
export function withProject(options: RunOptions, name: string): RunOptions {
  const { project: _kept, ...rest } = options;
  return name === "" ? rest : { ...rest, project: name };
}

/** The options with the reasoning effort set, or without one. */
export function withEffort(options: RunOptions, effort: StudioReasoningEffort | undefined): RunOptions {
  const { reasoningEffort: _kept, ...rest } = options;
  return effort === undefined ? rest : { ...rest, reasoningEffort: effort };
}

/** What the run request carries: only the options that differ from the defaults. */
export function runPolicyOf(options: RunOptions): StudioRunPolicy {
  return {
    ...(options.multitaskStrategy === "" ? {} : { multitaskStrategy: options.multitaskStrategy }),
    ...(options.onDisconnect === "continue" ? {} : { onDisconnect: options.onDisconnect }),
    ...(options.afterSeconds > 0 ? { afterSeconds: options.afterSeconds } : {}),
    ...(options.durability === "sync" ? {} : { durability: options.durability })
  };
}

/** One line under Run when the options differ from the defaults; undefined otherwise. A page whose Project choice sits beside Run
 * (`projectBeside`) does not say the project again here. */
export function runOptionsNote(options: RunOptions, seedable = false, reasoning = false, projectBeside = false): string | undefined {
  const parts = [
    options.multitaskStrategy === "" ? undefined
      : `If busy: ${MULTITASK_CHOICES.find((item) => item.value === options.multitaskStrategy)!.label.toLowerCase()}`,
    options.onDisconnect === "cancel" ? "Cancel if this page closes" : undefined,
    options.afterSeconds > 0 ? `Starts after ${options.afterSeconds} s` : undefined,
    options.durability === "exit" ? "Steps kept only when the turn stops" : undefined,
    seedsFromThreadState(options, seedable) ? "Gets the last turn's results" : undefined,
    reasoning && options.reasoningEffort !== undefined ? `Reasoning effort ${options.reasoningEffort}` : undefined,
    projectBeside || runProjectOf(options) === undefined ? undefined : `New runs go to ${runProjectOf(options)}`
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** Why a typed delay cannot be used, or undefined; an empty field is no delay. */
export function afterSecondsProblem(text: string): string | undefined {
  return text.trim() === "" || /^\d+$/.test(text.trim()) ? undefined : "Write whole seconds, for example 3. 0 starts at once.";
}

/** A delay typed in the sheet: whole seconds from 0 (no cap below the protocol's ceiling); anything else is 0. */
export function parseAfterSeconds(text: string): number {
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 ? Math.min(value, STUDIO_MAX_AFTER_SECONDS) : 0;
}
