// The protected worker's private entry path (caller-guard B2 writer LOADER; D2 B2-C; CORE SEAM-EXPORTS
// consumedFromLoader; fixes B2-C-INFOFLOW-001). worker-runtime.ts calls createProtectedWorkerEntries with the
// bootstrap capability. Its FIRST statements obtain the worker's real lifecycle and protected imports through the
// private seam (lifecycleFor/protectedImportsFor), which refuse NO_WORKER_AUTHORITY for anything the bootstrap did not
// mint before any other value is read or invoked; the project loader is assembled from the same capability. No
// caller-supplied lifecycle, import or loader port is accepted, so a direct import of this module grants nothing.
// loadWorkerProject verifies the closure-issued ticket before it reads the target, re-checks liveness after every
// await and runs every user-derived read inside lifecycle.dispatch. Ordinary failures keep their native TypeScript
// diagnostics; a boundary refusal is never turned into a diagnostic or a retry. The loaded project is committed as
// the LAST synchronous step (worker-runtime commits only if this did not).

import { studioToolJournalInMemory, studioToolJournalSource } from "./tool-journal.js";
import { pathToFileURL } from "node:url";
import { resolveFutureAgiTracingConfig } from "@omega/core";
import type { StudioEntryLoadError, StudioTypeScriptLoader } from "@omega/studio-protocol";
import { isBoundaryFailure, StudioBoundaryRefusal } from "../boundary/contracts.js";
import type { BootstrapCapability, BoundaryTicket, FileUrl, ProtectedImports, State, WorkerLifecycle } from "../boundary/contracts.js";
import { lifecycleFor, protectedImportsFor } from "../boundary/private-runtime-bridge.js";
import { createProtectedProjectLoader, type ProtectedLoadedProject, type ProtectedProjectLoader } from "../boundary/protected-project-loader.js";
import { studioConfiguredModels } from "../models/configured.js";
import { discoverStudioProject, workflowModuleSource, type StudioProjectSource } from "../project/manifest.js";
import { projectEntryDisplayMetadata, type StudioProject, type StudioProjectEntry } from "../project/types.js";
import type { StudioWorkflowFixture } from "../server.js";
import { STUDIO_BOUNDARY_DISCLOSURE, type LoadedWorkerProject, type StudioWorkerModuleStore } from "./entries.js";
import type { StudioWorkerEntry, StudioWorkerProject, StudioWorkerStoreMethod, StudioWorkerTarget } from "./messages.js";
import { refuseHostCodeUnderLayoutH } from "./layout-h.js";
import { typeScriptLoadError } from "./typescript.js";
import { workerProjectEnv } from "./worker-env.js";
import { STUDIO_PROVIDERS } from "../keys/providers.js";
import { studioCarriedAgents } from "../team/carried.js";
import type { StudioSecretValues } from "../http/redaction.js";

export interface ProtectedWorkerEntries {
  loadWorkerProject(ticket: BoundaryTicket, target: StudioWorkerTarget, loader: StudioTypeScriptLoader, importLimitMs?: number): Promise<LoadedWorkerProject>;
}

/** worker-runtime loads in PROJECT_LOADING; POLICY_ACTIVE is accepted as the SEAM-EXPORTS r1 shape. */
const LOAD_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING"] as const);
const STORE_METHODS: readonly StudioWorkerStoreMethod[] = Object.freeze(["save", "get", "list", "saveIf", "close"] as const);
/** A host's first worker (host.ts counts generations from 1 on each start): the one worker that prints the notice. */
const FIRST_GENERATION: string = "1";

/**
 * The capability is the only authority input; `announceSecrets` is worker-runtime's own (ticket-checked) secrets
 * handshake and project-core registration, invoked only after a live ticket and the env are in place.
 */
export function createProtectedWorkerEntries(
  capability: BootstrapCapability, announceSecrets: (values: readonly string[], exactValues?: readonly string[]) => Promise<void>,
  secrets?: StudioSecretValues
): ProtectedWorkerEntries {
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  const imports: ProtectedImports = protectedImportsFor(capability);
  const projectLoader: ProtectedProjectLoader = createProtectedProjectLoader(capability);

  async function loadWorkerProject(ticket: BoundaryTicket, target: StudioWorkerTarget, loader: StudioTypeScriptLoader, importLimitMs?: number): Promise<LoadedWorkerProject> {
    // The closure-issued ticket first: nothing about the target, loader or callback is read before it passes.
    lifecycle.assertLive(ticket, LOAD_STATES);
    function checked<T>(action: () => T): T {
      lifecycle.assertLive(ticket, LOAD_STATES);
      return imports.callProject(ticket, action);
    }
    try {
      const source: StudioProjectSource = checked((): StudioProjectSource => sourceOf(target, lifecycle.view().generationId));
      // Layout H: this worker runs as the host, so a module or JSON declaration (a restart after a crash re-reads the manifest) is
      // refused here, before the notice, the env or any import.
      checked((): void => { refuseHostCodeUnderLayoutH(source); });
      // The shipped notice (REQUIRED-DISCLOSURE-r2, one source constant), written before any project module runs, once per
      // omega dev start: by the host's first worker. The host does not start when that worker cannot load the project, so
      // a worker restarted after a save or a crash always follows the notice the first one printed.
      if (lifecycle.view().generationId === FIRST_GENERATION) checked((): void => { process.stderr.write(`${STUDIO_BOUNDARY_DISCLOSURE}\n`); });
      const loaded: ProtectedLoadedProject = await lifecycle.afterAwait(ticket, LOAD_STATES, projectLoader.load(ticket, source, {
        ...(secrets === undefined ? {} : { secrets }), importLimitMs,
        beforeImport: (values: readonly string[], exactValues?: readonly string[]): Promise<void> =>
          exactValues === undefined ? announceSecrets(values) : announceSecrets(values, exactValues)
      }));
      lifecycle.assertLive(ticket, LOAD_STATES);
      const project: StudioProject = loaded.project;
      const entries: StudioProjectEntry[] = [];
      for (const original of project.entries) {
        entries.push(checked((): StudioProjectEntry => withTypeScriptError(original, source, loaded.failures, loader)));
      }
      const fixtures: Map<string, StudioWorkflowFixture> = new Map<string, StudioWorkflowFixture>();
      const descriptions: StudioWorkerEntry[] = [];
      for (const entry of entries) {
        const fixture: StudioWorkflowFixture | undefined = checked((): StudioWorkflowFixture | undefined => entry.body?.fixture);
        if (fixture !== undefined) fixtures.set(entry.id, fixture);
        descriptions.push(checked((): StudioWorkerEntry => describeEntry(entry, fixture)));
      }
      let store: StudioWorkerModuleStore | undefined;
      let methods: StudioWorkerStoreMethod[] = [];
      if (source.source === "workflow") {
        const id: string = entries[0]?.id ?? "";
        // A user getter: never folded into an unchecked continuation after an await.
        const value: unknown = checked((): unknown => loaded.modules.get(id)?.["store"]);
        if (value !== null && typeof value === "object") {
          const selected: StudioWorkerModuleStore = value as StudioWorkerModuleStore;
          store = selected;
          methods = checked((): StudioWorkerStoreMethod[] => STORE_METHODS.filter(
            (name: StudioWorkerStoreMethod): boolean => typeof (selected as unknown as Record<string, unknown>)[name] === "function"));
        }
      }
      const keyEnv: Record<string, string> | undefined = workerProjectEnv(STUDIO_PROVIDERS.flatMap((provider) => provider.variables));
      const description: StudioWorkerProject = {
        name: project.name, root: project.root, source: project.source, secretValues: [...project.secretValues],
        ...(project.exactSecretValues === undefined ? {} : { exactSecretValues: [...project.exactSecretValues] }),
        ...(keyEnv === undefined ? {} : { keyEnv }),
        ...(project.skippedConfigs === undefined ? {} : { skippedConfigs: project.skippedConfigs.map((item) => ({ ...item })) }),
        entries: descriptions,
        // Read after the manifest env was applied: on means this worker sends traces to Future AGI.
        tracing: checked((): "on" | "off" => resolveFutureAgiTracingConfig(process.env) === undefined ? "off" : "on"),
        ...(store === undefined ? {} : { store: { methods } })
      };
      const candidate: LoadedWorkerProject = { description, fixtures, ...(store === undefined ? {} : { store }) };
      lifecycle.assertLive(ticket, LOAD_STATES);
      return lifecycle.commitLoaded(ticket, candidate);
    } catch (error: unknown) {
      // Revocation dominates the rejection; otherwise the failure (a boundary refusal stays unwrapped) propagates.
      lifecycle.assertLive(ticket, LOAD_STATES);
      throw error;
    }
  }

  return Object.freeze({ loadWorkerProject });
}

function ownData(target: object, key: string): unknown {
  const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(target, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** The parent's target is IPC data: own data fields only, read once; it never selects an importer or a callback. */
function sourceOf(target: StudioWorkerTarget, generationId: string): StudioProjectSource {
  if (target !== null && typeof target === "object") {
    const kind: unknown = ownData(target, "kind");
    if (kind === "project") {
      const location: unknown = ownData(target, "path");
      if (typeof location === "string") return discoverStudioProject(location);
    } else if (kind === "workflow") {
      const modulePath: unknown = ownData(target, "modulePath");
      const cwd: unknown = ownData(target, "cwd");
      if (typeof modulePath === "string" && typeof cwd === "string") return workflowModuleSource(modulePath, cwd);
    }
  }
  throw new StudioBoundaryRefusal("POLICY_INVALID", generationId, "project", "The protected worker was given an invalid project target.");
}

function withTypeScriptError(
  entry: StudioProjectEntry, source: StudioProjectSource, failures: ReadonlyMap<FileUrl, unknown>, loader: StudioTypeScriptLoader
): StudioProjectEntry {
  if (entry.loadError === undefined) return entry;
  const declaration: StudioProjectSource["declarations"][number] | undefined = source.declarations.find(
    (item: StudioProjectSource["declarations"][number]): boolean => item.id === entry.id);
  if (declaration?.type !== "module") return entry;
  const error: unknown = failures.get(pathToFileURL(declaration.modulePath).href);
  // The private loader never records a boundary refusal as an ordinary failure; refuse to adapt one regardless.
  if (isBoundaryFailure(error)) throw error;
  const replaced: StudioEntryLoadError | undefined = error === undefined ? undefined :
    typeScriptLoadError(error, entry.id, declaration.module, source.root, loader);
  return replaced === undefined ? entry : { ...entry, loadError: replaced };
}

function describeEntry(entry: StudioProjectEntry, fixture: StudioWorkflowFixture | undefined): StudioWorkerEntry {
  const body: StudioProjectEntry["body"] = entry.body;
  const journal = fixture === undefined ? undefined : studioToolJournalSource(fixture);
  return {
    id: entry.id, kind: entry.kind, label: entry.label, source: { ...entry.source },
    ...projectEntryDisplayMetadata(entry),
    ...(fixture === undefined ? {} : { configuredModels: json(studioConfiguredModels(fixture)) }),
    ...(journal === undefined ? {} : { toolJournal: journal }),
    ...(fixture !== undefined && studioToolJournalInMemory(fixture) ? { toolJournalInMemory: true as const } : {}),
    ...(entry.inputSchema === undefined ? {} : { inputSchema: json(entry.inputSchema) }),
    ...(entry.presetDeclarations === undefined ? {} : { presetDeclarations: json(entry.presetDeclarations) }),
    ...(entry.graphSchemas === undefined ? {} : { graphSchemas: json(entry.graphSchemas) }),
    ...(entry.loadError === undefined ? {} : { loadError: { ...entry.loadError } }),
    ...(body === undefined ? {} : {
      body: {
        ...(body.workflow === undefined ? {} : { workflow: json(body.workflow) }),
        ...(body.agent === undefined ? {} : { agent: json(body.agent) }),
        agents: json(body.agents), tools: json(body.tools),
        ...carriedOf(fixture === undefined ? body : { ...body, fixture }),
        ...fallbackModelProvidersOf(fixture),
        ...(body.outputSchema === undefined ? {} : { outputSchema: json(body.outputSchema) }),
        runnable: fixture !== undefined
      }
    })
  };
}

/** Alternative provider ids declared on registered providers (e.g. `houseModel().studioFallbackProviders`), keyed by model id. */
function fallbackModelProvidersOf(fixture: StudioWorkflowFixture | undefined): { readonly fallbackModelProviders?: Record<string, readonly string[]> } {
  type RegistryLike = { readonly list?: () => readonly string[]; readonly has?: (id: string) => boolean; readonly get?: (id: string) => unknown };
  const app = fixture?.app as { readonly providers?: RegistryLike; readonly runtime?: { readonly providers?: RegistryLike } } | undefined;
  const runner = fixture?.runnerOptions?.runtime as { readonly providers?: RegistryLike } | undefined;
  const map: Record<string, readonly string[]> = {};
  for (const registry of [app?.providers, app?.runtime?.providers, runner?.providers]) {
    if (typeof registry?.list !== "function" || typeof registry?.get !== "function") continue;
    for (const id of registry.list()) {
      if (typeof id !== "string" || id === "" || Object.hasOwn(map, id)) continue;
      let item: unknown;
      try { item = registry.has === undefined || registry.has(id) ? registry.get(id) : undefined; } catch { continue; }
      if (item === null || typeof item !== "object") continue;
      const fallbacks = (item as { studioFallbackProviders?: unknown }).studioFallbackProviders;
      if (Array.isArray(fallbacks) && fallbacks.every((v): v is string => typeof v === "string" && v !== "")) {
        map[id] = [...fallbacks];
      }
    }
  }
  return Object.keys(map).length === 0 ? {} : { fallbackModelProviders: map };
}

/** The agents the entry carries beside its own, described where the code is; nothing when there are none (team/carried.ts). */
function carriedOf(body: NonNullable<StudioProjectEntry["body"]>): { readonly carriedAgents?: ReturnType<typeof studioCarriedAgents> } {
  const carried = studioCarriedAgents(body);
  return carried.length === 0 ? {} : { carriedAgents: json(carried) };
}

/** A JSON copy: functions and other values JSON cannot carry are dropped, as they would be on the channel. */
function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
