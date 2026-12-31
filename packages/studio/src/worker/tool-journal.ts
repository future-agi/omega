// The tool journal a served project's runs get: one concern. `omega serve` names its run store file in the worker's
// environment (tool-journal-env.ts). The worker bootstrap then installs core's process default tool journal on that
// file, before any project entry is imported, so a runtime or runner the project builds journals into it unless the
// project sets its own. Core scopes an agent step's calls by run, node and step, so two runs, or two steps of one run,
// never share a call key.
import {
  AgentWorkflowRunner, InMemoryOmegaDurableTaskJournalStore, SqliteOmegaDurableTaskJournalStore, toolJournalSource, defaultToolJournalIsSet, requireToolJournal, setDefaultToolJournal,
  type OmegaDurableTaskJournalFilter, type OmegaDurableTaskJournalRecord, type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore, type OmegaToolJournalDefaultContext, type OmegaToolJournalSource, type RuntimeJournalOptions
} from "@omega/core";
import type { StudioWorkflowFixture } from "../server.js";
import { STUDIO_TOOL_JOURNAL_REQUIRED_ENV, STUDIO_TOOL_JOURNAL_STORE_ENV } from "./tool-journal-env.js";

let journalStore: OmegaDurableTaskJournalStore | undefined;
let provider: ((context: OmegaToolJournalDefaultContext) => RuntimeJournalOptions) | undefined;

/** A store that opens its own connection to the file on first use: the default is read synchronously. SQLite serializes writers (WAL, busy timeout). */
function lazyStore(file: string): OmegaDurableTaskJournalStore {
  let opened: Promise<SqliteOmegaDurableTaskJournalStore> | undefined;
  const open = () => opened ??= SqliteOmegaDurableTaskJournalStore.open(file);
  return {
    save: async (input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord) => (await open()).save(input),
    get: async (key: string) => (await open()).get(key),
    list: async (filter?: OmegaDurableTaskJournalFilter) => (await open()).list(filter)
  };
}

/**
 * Installs the process default tool journal when `env` names a store file, and the requirement when it says so. Safe to
 * call again (a second load in the same worker): it never sets a different default.
 */
export function installWorkerToolJournal(env: NodeJS.ProcessEnv = process.env): void {
  const file = Object.hasOwn(env, STUDIO_TOOL_JOURNAL_STORE_ENV) ? env[STUDIO_TOOL_JOURNAL_STORE_ENV] : undefined;
  if (file === undefined || file === "") return;
  if (journalStore === undefined) {
    const store = journalStore = lazyStore(file);
    const cache = new Map<string, RuntimeJournalOptions>();
    provider = (context) => {
      // A runner's journal is keyed by its workflow. A runtime's is the fallback for agent steps, which core
      // scopes further by run, node and step.
      const runId = context.kind === "workflow" && context.workflowId !== undefined ? `workflow-${context.workflowId}` : "runtime";
      let journal = cache.get(runId);
      if (journal === undefined) cache.set(runId, journal = { store, runId });
      return journal;
    };
  }
  if (!defaultToolJournalIsSet()) setDefaultToolJournal(provider!);
  if (Object.hasOwn(env, STUDIO_TOOL_JOURNAL_REQUIRED_ENV) && env[STUDIO_TOOL_JOURNAL_REQUIRED_ENV] === "1") requireToolJournal();
}

/** The journal a no-app runner may fall back on: the serve store under the workflow's id. Undefined without an installed journal. */
export function studioWorkflowJournal(workflowId: string): RuntimeJournalOptions | undefined {
  return journalStore === undefined ? undefined : { store: journalStore, runId: `workflow-${workflowId}` };
}

/**
 * Whether the tool journal of an entry's runs lives in this process's memory only (core's in-memory store, whichever copy of core the
 * project uses): it is empty after the process is gone, so it keeps no call of a run that is cut off with it.
 */
export function studioToolJournalInMemory(fixture: StudioWorkflowFixture): boolean {
  try {
    const app = fixture.app as { readonly runtime?: { readonly journal?: RuntimeJournalOptions } } | undefined;
    const journal = app === undefined ? new AgentWorkflowRunner({ ...(fixture.runnerOptions ?? {}) }).toolJournalFor(fixture.workflow.id).journal : app.runtime?.journal;
    return journal?.store.constructor.name === InMemoryOmegaDurableTaskJournalStore.name;
  } catch {
    return false;
  }
}

const SOURCES: readonly string[] = ["explicit", "default", "run-store", "none"];

/**
 * Which step of core's precedence supplies the tool journal of an entry's runs: an app's runtime, or the runner Studio
 * builds for a bare graph from the entry's runner options (plus the serve store as its run-store journal). Undefined
 * when it cannot be told (a project on a copy of core that is not this one and does not say).
 */
export function studioToolJournalSource(fixture: StudioWorkflowFixture): OmegaToolJournalSource | undefined {
  try {
    if (fixture.app !== undefined) {
      try { return toolJournalSource(fixture.app as Parameters<typeof toolJournalSource>[0]); } catch {
        const runtime = (fixture.app as { readonly runtime?: { readonly journalSource?: unknown } }).runtime;
        const source = runtime === undefined ? undefined : runtime.journalSource;
        return typeof source === "string" && SOURCES.includes(source) ? source as OmegaToolJournalSource : undefined;
      }
    }
    const runStoreJournal = studioWorkflowJournal(fixture.workflow.id);
    return toolJournalSource(new AgentWorkflowRunner({ ...(fixture.runnerOptions ?? {}), ...(runStoreJournal === undefined ? {} : { runStoreJournal }) }));
  } catch {
    return undefined;
  }
}
