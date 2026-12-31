// What a loaded Studio project is: its entries, each with what it declares (graph, agents, tools, input
// schema) and, when it can run here, the fixture the run executor runs. An entry that failed to load keeps
// its named load error and nothing else, so the rest of the project still serves.

import type { AgentSpec, AgentWorkflow, JsonObject, ToolDefinition } from "@omega/core";
import type { StudioEntry, StudioEntryLoadError, StudioEntryUi, StudioSkippedConfig } from "@omega/studio-protocol";
import type { StudioWorkflowFixture } from "../server.js";
import type { StudioCarriedAgent } from "../team/carried.js";

/** A tool as Studio shows it: its declaration, never its code. */
export interface StudioToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

/** What a loaded entry declares and, when it can run on this server, how. */
export interface StudioEntryBody {
  /** The validated workflow graph; absent for an agent entry. */
  readonly workflow?: AgentWorkflow;
  /** The agent of an agent entry. */
  readonly agent?: AgentSpec;
  /** Agents the entry carries (beside any inline in its graph). */
  readonly agents: readonly AgentSpec[];
  readonly tools: readonly StudioToolDeclaration[];
  /** An agent's structured-output schema. */
  readonly outputSchema?: JsonObject;
  /** Present when this server can run the entry. */
  readonly fixture?: StudioWorkflowFixture;
  /**
   * The agents the entry carries besides its own, as its code declares them (team/carried.ts), described by the process that holds
   * the code: a worker describes them to its parent, which holds no app. Absent in a process that holds the code itself.
   */
  readonly carriedAgents?: readonly StudioCarriedAgent[];
  /**
   * Alternative provider ids that a registered custom provider (such as the support-desk sample's `houseModel()`) accepts
   * at call time in addition to the declared model's own prefix, keyed by model id. Propagated over worker IPC so Studio's
   * model-need check recognizes any configured vendor key.
   */
  readonly fallbackModelProviders?: Readonly<Record<string, readonly string[]>>;
}

// Derive the shared display shape from the existing public entry export; no new barrel export is needed.
export type StudioEntryDisplayMetadata = Pick<StudioEntry, "framework" | "state" | "requiredEnv" | "optionalEnv" | "interrupts" | "streams" | "runtime">;

/** Own validated display data only: no inherited values, accessors, inference or environment reads. */
export function projectEntryDisplayMetadata(entry: object): StudioEntryDisplayMetadata {
  const own = (value: object, key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  };
  const framework = own(entry, "framework");
  const state = own(entry, "state");
  const env: { requiredEnv?: string[]; optionalEnv?: string[] } = {};
  for (const key of ["requiredEnv", "optionalEnv"] as const) {
    const value = own(entry, key);
    const names = Array.isArray(value)
      ? Array.from({ length: value.length }, (_, index) => own(value, String(index))) : undefined;
    if (names?.every((name): name is string =>
      typeof name === "string" && name.length <= 128 && /^[A-Za-z_]/.test(name) && !/[^A-Za-z0-9_]/.test(name)
      && (key === "requiredEnv" || !/^(FI_|OMEGA_|PYTHON)/i.test(name)))) env[key] = names;
  }
  const interrupts = own(entry, "interrupts");
  const streams = ownStreams(own(entry, "streams"), own);
  // The bridge parser writes "unknown" for a missing language; a card must not print it.
  const rawRuntime = own(entry, "runtime");
  const language = typeof rawRuntime === "object" && rawRuntime !== null ? own(rawRuntime, "language") : undefined;
  const version = typeof rawRuntime === "object" && rawRuntime !== null ? own(rawRuntime, "version") : undefined;
  const program = typeof rawRuntime === "object" && rawRuntime !== null ? own(rawRuntime, "path") : undefined;
  const runtime = typeof language === "string" && language.trim() !== "" && language.length <= 40 && language !== "unknown"
    && (version === null || (typeof version === "string" && version.trim() !== "" && version.length <= 40))
    ? { language, version, ...(typeof program === "string" && program.trim() !== "" && program.length <= 300 ? { path: program } : {}) } : undefined;
  return {
    ...(typeof framework === "string" || framework === null ? { framework } : {}),
    ...(state === "native" || state === "save" || state === "replay" ? { state } : {}),
    ...env,
    ...(typeof interrupts === "boolean" ? { interrupts } : {}),
    ...(streams !== undefined ? { streams } : {}),
    ...(runtime !== undefined ? { runtime } : {})
  };
}

/** The declared stream kinds, as a fresh list, only when every own element is a known kind (at most three, no repeats). */
function ownStreams(value: unknown, own: (value: object, key: string) => unknown): Array<"message" | "update" | "custom"> | undefined {
  if (!Array.isArray(value) || value.length > 3) return undefined;
  const kinds: Array<"message" | "update" | "custom"> = [];
  for (let index = 0; index < value.length; index += 1) {
    const kind = own(value, String(index));
    if ((kind !== "message" && kind !== "update" && kind !== "custom") || kinds.includes(kind)) return undefined;
    kinds.push(kind);
  }
  return kinds;
}

export interface StudioProjectEntry extends StudioEntryDisplayMetadata {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  /** Relative to the project directory. */
  readonly source: { readonly module: string; readonly export: string | null };
  readonly inputSchema?: JsonObject;
  /** The manifest's run context schema and per-node configurable fields (what run presets may set). */
  readonly presetDeclarations?: StudioPresetDeclarations;
  /** A LangGraph bridge entry's own schemas, as its process described them (descriptive only; never run identity). */
  readonly graphSchemas?: StudioGraphSchemas;
  readonly loadError?: StudioEntryLoadError;
  readonly body?: StudioEntryBody;
  /** Which step of core's precedence supplies the entry's tool journal; known only for an entry a worker runs. */
  readonly toolJournal?: "explicit" | "default" | "run-store" | "none";
  /** That journal is in the worker's memory only, so it is gone with the worker. */
  readonly toolJournalInMemory?: true;
  /** The entry's built generative UI components (langgraph.json `ui`), served by the entry's ui routes. */
  readonly ui?: StudioEntryUi;
}

export interface StudioProject {
  readonly name: string;
  /** The project directory (absolute). */
  readonly root: string;
  readonly source: "manifest" | "fallback" | "workflow";
  readonly entries: readonly StudioProjectEntry[];
  /** Config files found and not loaded (a langgraph.json Studio cannot run), with the fixed reason and fix. Absent when none. */
  readonly skippedConfigs?: readonly StudioSkippedConfig[];
  /**
   * Values the manifest's env declared. Execution may see them; every body the server sends has them
   * replaced, so they never reach a browser.
   */
  readonly secretValues: readonly string[];
  /** Declared and effective inline LangGraph values: exact masking even below the ordinary length floor. */
  readonly exactSecretValues?: readonly string[];
}

/** Turns a ToolDefinition into its declaration. */
export function toolDeclaration(tool: ToolDefinition): StudioToolDeclaration {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

/** A LangGraph graph's own JSON schemas (get_input_jsonschema and so on); each present one is a JSON object. */
export interface StudioGraphSchemas {
  readonly input?: JsonObject;
  readonly output?: JsonObject;
  readonly state?: JsonObject;
  readonly config?: JsonObject;
}

/** What an entry's manifest declares for run presets: the context schema and each node's configurable fields. */
export interface StudioPresetDeclarations {
  readonly contextSchema?: JsonObject;
  readonly configurable?: Readonly<Record<string, JsonObject>>;
}

/** The default entry (a stateless run without `entry` runs it): the first ready entry that can run here. */
export function defaultEntryOf(project: StudioProject): StudioProjectEntry | undefined {
  return project.entries.find((entry) => entry.body?.fixture !== undefined);
}
