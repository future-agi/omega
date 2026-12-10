/**
 * A process-level default tool journal, for a host that runs code it does not write. A runtime or workflow runner
 * built with no `journal` takes the default: the value given to `setDefaultToolJournal`, else a file journal in
 * `OMEGA_TOOL_JOURNAL_DIR`. The precedence is an explicit `journal` option (`false` included) > this default > the
 * journal a run store implies (`runStoreJournal`) > none. `requireToolJournal()` makes a host refuse to run tools
 * with no journal at all.
 *
 * The state lives on the global object under a registered symbol, so two copies of this package in one process share
 * it. Every read is of an own field of an object with no prototype.
 */
import { accessSync, constants, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { RuntimeJournalOptions } from "./types.js";

/** The journal a process default names: the shape a runtime's `journal` option takes. */
export type OmegaToolJournalDefault = RuntimeJournalOptions;

/** What a function default is told about the runtime or workflow that asks for a journal. */
export interface OmegaToolJournalDefaultContext {
  /** `"runtime"` for an `OmegaRuntime` (and so an app), `"workflow"` for an `AgentWorkflowRunner`. */
  readonly kind: "runtime" | "workflow";
  /** The workflow's id, for a runner asking while it runs a workflow; absent otherwise. */
  readonly workflowId?: string;
}

/** Which step of the precedence supplied a journal. */
export type OmegaToolJournalSource = "explicit" | "default" | "run-store" | "none";

type Default = OmegaToolJournalDefault | ((context: OmegaToolJournalDefaultContext) => OmegaToolJournalDefault | undefined);
interface State { value?: Default; required?: boolean; readonly stores: Map<string, OmegaToolJournalDefault> }

const KEY = Symbol.for("omega.toolJournalDefaults");
export const OMEGA_TOOL_JOURNAL_DIR_ENV = "OMEGA_TOOL_JOURNAL_DIR";

function state(): State {
  const holder = globalThis as unknown as Record<symbol, State | undefined>;
  return holder[KEY] ??= Object.assign(Object.create(null) as State, { stores: new Map() });
}

const own = <T>(value: object, key: string): T | undefined => Object.hasOwn(value, key) ? (value as Record<string, T>)[key] : undefined;

/**
 * Sets the default tool journal for runtimes and runners built with no `journal`. Call it once, before building them
 * (a runtime reads it when it is built; a runner, when it runs a workflow). A function form is called with the
 * target's context and may return `undefined` for none, so a host can key a journal per deployment or workflow.
 *
 * @throws TypeError when a default is already set to another value.
 */
export function setDefaultToolJournal(journal: OmegaToolJournalDefault | ((context: OmegaToolJournalDefaultContext) => OmegaToolJournalDefault | undefined)): void {
  if (typeof journal !== "function" && (typeof journal !== "object" || journal === null)) {
    throw new TypeError("setDefaultToolJournal takes a journal ({ store, runId }) or a function that returns one.");
  }
  const current = state();
  const set = own<Default>(current, "value");
  if (set !== undefined && set !== journal) throw new TypeError("A default tool journal is already set in this process; it can be set once.");
  current.value = journal;
}

/** Whether `setDefaultToolJournal` has been called in this process. */
export function defaultToolJournalIsSet(): boolean {
  return own<Default>(state(), "value") !== undefined;
}

/** Makes a host refuse to run a workflow with tool nodes, or an agent with tools, that has no tool journal. Idempotent. */
export function requireToolJournal(): void {
  state().required = true;
}

/** Whether `requireToolJournal()` has been called in this process. */
export function toolJournalRequired(): boolean {
  return own<boolean>(state(), "required") === true;
}

/** Clears the default and the requirement. For tests, through `@omega/core/testing`. */
export function resetToolJournalDefaultsForTests(): void {
  const current = state();
  delete current.value;
  delete current.required;
  current.stores.clear();
}

/** Throws when `OMEGA_TOOL_JOURNAL_DIR` is set to a directory that cannot be created or written. */
export function assertToolJournalDir(): void {
  const dir = process.env[OMEGA_TOOL_JOURNAL_DIR_ENV];
  if (dir === undefined || dir === "") return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK);
  } catch {
    throw new Error(`${OMEGA_TOOL_JOURNAL_DIR_ENV} is not a writable directory.`);
  }
}

/** The process default for a target, or undefined: the value or function result, else a file journal in `OMEGA_TOOL_JOURNAL_DIR`. */
export function resolveDefaultToolJournal(context: OmegaToolJournalDefaultContext): OmegaToolJournalDefault | undefined {
  const set = own<Default>(state(), "value");
  if (set !== undefined) {
    const journal = typeof set === "function" ? set(context) : set;
    if (journal !== undefined) return journal;
  }
  const dir = process.env[OMEGA_TOOL_JOURNAL_DIR_ENV];
  if (dir === undefined || dir === "") return undefined;
  assertToolJournalDir();
  // One file per runtime, and one per workflow id, so the journals of different workflows never share a key space.
  const key = context.kind === "workflow" && context.workflowId !== undefined
    ? `workflow-${createHash("sha256").update(context.workflowId).digest("hex").slice(0, 16)}`
    : context.kind;
  const stores = state().stores;
  const cacheKey = `${dir}\0${key}`;
  let journal = stores.get(cacheKey);
  if (journal === undefined) {
    journal = { store: new FileOmegaDurableTaskJournalStore(path.join(dir, `tool-journal-${key}.json`)), runId: key };
    stores.set(cacheKey, journal);
  }
  return journal;
}

/** What a runtime or runner takes for its `journal` option, resolved with the precedence above (without a run store). */
export interface ResolvedToolJournal {
  readonly journal: RuntimeJournalOptions | undefined;
  readonly source: OmegaToolJournalSource;
  /** `journal: false` was given: no journal and no warning. */
  readonly optedOut: boolean;
}

export function resolveToolJournal(
  option: RuntimeJournalOptions | false | undefined,
  context: OmegaToolJournalDefaultContext,
  runStoreJournal?: RuntimeJournalOptions
): ResolvedToolJournal {
  if (option === false) return { journal: undefined, source: "none", optedOut: true };
  if (option !== undefined) return { journal: option, source: "explicit", optedOut: false };
  const fromDefault = resolveDefaultToolJournal(context);
  if (fromDefault !== undefined) return { journal: fromDefault, source: "default", optedOut: false };
  if (runStoreJournal !== undefined) return { journal: runStoreJournal, source: "run-store", optedOut: false };
  return { journal: undefined, source: "none", optedOut: false };
}

export const TOOL_JOURNAL_REQUIRED_FOR_WORKFLOW = "a tool journal is required for workflows with tool nodes on this host";
export const TOOL_JOURNAL_REQUIRED_FOR_AGENT = "a tool journal is required for agents with tools on this host";
