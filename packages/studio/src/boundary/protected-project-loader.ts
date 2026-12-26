import type { JsonObject } from "@omega/core";
// The protected worker's private project loader (caller-guard B2 writer LOADER; D2 B2-B; ledger L01). It mirrors the
// public entry-loader.ts (env before any import, declarations, the omega init companion, kinds, typed per-entry
// results) on the worker's real authority only: the lifecycle and the protected imports come from the bootstrap
// capability through the private seam (lifecycleFor/protectedImportsFor refuse NO_WORKER_AUTHORITY for anything the
// bootstrap did not mint, before any other read). No caller importer, callback, port, URL or ambient scope selects
// what is loaded. Every module load goes through ProtectedImports.importFile with a ticket-bound edge; every await is
// re-checked (afterAwait); every read of user-derived values and every kind callback runs inside lifecycle.dispatch.
// A boundary refusal from any import, export read or kind callback is FATAL for the whole load: it is rethrown
// unwrapped and never becomes an entry diagnostic or a retry. Ordinary module failures (a syntax error, a missing
// package) stay that entry's named load error, as in the public loader.

import { bridgeChildEnvironment } from "./bridge-child-environment.js"; import { entryEnvironment, ownEnvironmentOf } from "./entry-environment.js"; import { variableSecrets } from "./provider-setting-secrets.js";
import { type NameList, addressLeftOut, isProviderAddress, isProviderSetting, keysWithoutTheirSettings, otherHostOf, PROVIDER_KEY_SETTINGS, providerSettingsBeside } from "./provider-settings.js";
import { followSessionModelKeys, workerSessionEnvironment, workerTypedKeys } from "../worker/worker-env.js";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createOmega, PROJECT_CAPABILITIES_FILENAME, SkillRegistry,
  type ProviderRegistry, type SkillManifest, type ToolDefinition
} from "@omega/core";
import { STUDIO_ENTRY_ID_PATTERN, studioHostEnvNameClass, type StudioEntryLoadError, type StudioManifestEnv } from "@omega/studio-protocol";
import {
  BRIDGE_ENTRY_KIND, BRIDGE_MAX_VARIABLES, BRIDGE_PASSED_VARIABLES, allowBridgeStarts, bridgeDataRoot, bridgeDeployDeclaredEnv, bridgeEnvPassthrough, bridgeHostConfiguration, bridgeLoadError, stopAllBridgeProcesses, bridgeVariableProblem,
  BRIDGE_PROXY_VARIABLES, bridgeProxyUserinfoSecrets, BRIDGE_ENV_PASSTHROUGH_VARIABLE, projectChildEnvironment, startBridge, type BridgeEntryValue, type BridgeProcess, type BridgeSource, type BridgeStart
} from "@omega/studio-adapter-bridge";
import { modelProviders } from "../project/model-providers.js";
import { modelObjectHint } from "../project/entry-model-hint.js";
import { STUDIO_ENTRY_KINDS, recognisedEntryKind, studioEntryKind, type StudioEntryKind } from "../project/entry-kinds.js";
import { isAgentAddress, readConfinedManifestEnv, StudioEnvironment } from "../project/env.js";
import { jsonEntryModule } from "../project/init-capabilities.js";
import { isJavaScriptBridge, isNodeDiscoveryBridge, isOwnNodeRuntime, isPythonDiscoveryBridge, pythonBridgeRuntimeVariableProblem } from "../project/foreign-sources.js";
import { StudioSecretValues, StudioStreamRedactor } from "../http/redaction.js";
import type { StudioEntryDeclarationSource, StudioProjectSource } from "../project/manifest.js";
import { entryLoadError, importLoadError } from "../project/module-errors.js";
import { projectEntryDisplayMetadata, type StudioEntryBody, type StudioProject, type StudioProjectEntry } from "../project/types.js";
import type { StudioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { parseStudioPythonDebug, STUDIO_PYTHON_DEBUG_VARIABLE, type StudioPythonDebug } from "../worker/python-debug.js";
import { isBoundaryFailure } from "./contracts.js";
import { captureHostLaunchEnvironment } from "./host-launch-environment.js";
import type {
  BootstrapCapability, BoundaryFailure, BoundaryTicket, CloseTicket, FileUrl, LoadEdge, ModuleNamespace, ProtectedImports, RouteClass, SourceFormat,
  State, WorkerLifecycle
} from "./contracts.js";
import { lifecycleFor, protectedImportsFor } from "./private-runtime-bridge.js";
import { studioLayoutH } from "../worker/layout-h.js";

const liveBridges = new Set<BridgeProcess>();
/**
 * Names a graph child under an operator limit may not be given, declared or on the operator's list, matched case-insensitively (the r4c
 * set, as agent-server serve/auth/python-auth.ts refusedWorkerName): the server's and host's own, the loader's and the dynamic
 * linker's, name resolution, TLS trust, proxies, the shell's, and model endpoints. studio-protocol studioHostEnvNameClass
 * replaces this module-local predicate on compose. A refused base name (PATH, HOME, TMPDIR) keeps the host's own value.
 */
const REFUSED_CHILD_PREFIXES: readonly string[] = ["OMEGA_", "FI_", "LD_", "DYLD_", "PYTHON", "MALLOC_", "GIT_", "OPENSSL_", "AGENTCC_"];
const REFUSED_CHILD_NAMES: ReadonlySet<string> = new Set([
  "NODE_OPTIONS", "NODE_PATH", "GLIBC_TUNABLES", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE",
  "HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "RESOLV_HOST_CONF", "NIS_PATH", "GCONV_PATH", "GETCONF_DIR", "LOCPATH", "NLSPATH", "TZDIR", "TMPDIR",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY", "FTP_PROXY", "WS_PROXY", "WSS_PROXY", "SOCKS_PROXY", "SOCKS5_PROXY",
  "PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "HOME"
]);
const REFUSED_CHILD_SUFFIXES: readonly string[] = ["_BASE_URL", "_API_BASE", "_API_HOST"];
const PROVIDER_KEYS: ReadonlySet<string> = new Set(PROVIDER_KEY_SETTINGS.flatMap(({ keys }) => keys));
/** Whether `name` is the key of a provider on the list. */
const isProviderKey = (name: string): boolean => PROVIDER_KEYS.has(name);
/** How often a project is started again because it asked for a key while it loaded, or because a file of it loads only now. */
const LOADING_KEYS_MAX = 6;
const refusedChildName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return REFUSED_CHILD_PREFIXES.some((prefix) => upper.startsWith(prefix)) || REFUSED_CHILD_NAMES.has(upper) ||
    REFUSED_CHILD_SUFFIXES.some((suffix) => upper.endsWith(suffix)) || (upper.startsWith("FI_") && (upper.endsWith("_URL") || upper.endsWith("_ENDPOINT")));
};
/** A name's own string value in `from`, else undefined. */
const ownValue = (from: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const value = Object.hasOwn(from, name) ? from[name] : undefined;
  return typeof value === "string" ? value : undefined;
};

/** Deployment data erase: stops every live bridge child (all of them started through startBridgeProcess) and refuses new starts. */
export const stopBridgesForErase = (): Promise<number> => stopAllBridgeProcesses({ refuseStarts: true });
/** Lifts the refusal stopBridgesForErase set. */
export const allowBridgesAfterErase = (): void => allowBridgeStarts();

export async function stopProtectedProjectBridges(capability: BootstrapCapability, closing: CloseTicket): Promise<void> {
  lifecycleFor(capability).assertDrained(closing);
  const bridges = [...liveBridges];
  for (const bridge of bridges) bridge.stop();
  await Promise.all(bridges.map((bridge) => bridge.exited));
}

/** What the private loader returns: the project, each loaded entry module and the ordinary import failures. */
export interface ProtectedLoadedProject {
  readonly project: StudioProject;
  /** Each module that loaded, by entry id, for companion exports (such as `store`). */
  readonly modules: ReadonlyMap<string, ModuleNamespace>;
  /** Ordinary (never boundary) import failures by target file URL, for the native TypeScript diagnostics. */
  readonly failures: ReadonlyMap<FileUrl, unknown>;
}

export interface ProtectedProjectLoadOptions {
  /**
   * Told every manifest env value once the env is applied and before any module is imported (the worker's
   * secrets handshake). Its rejection stops the load: no project module runs.
   */
  readonly beforeImport: (secretValues: readonly string[], exactValues?: readonly string[]) => Promise<void>;
  /** Worker-owned live session history, including exact inline values replayed by the parent handshake. */
  readonly secrets?: StudioSecretValues;
  /** `omega serve` started this worker, not a person at their own machine (omega dev). */
  readonly served?: boolean;
  /** `omega dev` started this worker and shows its output in a person's own terminal. Not said for a program that embeds Studio, nor for a server. */
  readonly dev?: boolean;
}

export interface ProtectedProjectLoader {
  load(ticket: BoundaryTicket, source: StudioProjectSource, options: ProtectedProjectLoadOptions): Promise<ProtectedLoadedProject>;
}

type Companion =
  | { readonly ok: true; readonly module: ModuleNamespace }
  | { readonly ok: false; readonly error: (entryId: string) => StudioEntryLoadError };

interface FactoryGuard {
  module: ModuleNamespace;
  refusal: BoundaryFailure | undefined;
}

/** worker-runtime loads in PROJECT_LOADING; POLICY_ACTIVE is accepted as the SEAM-EXPORTS r1 shape. */
const LOAD_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING"] as const);
/** The module names `omega init` writes its tools and skills to, in the order they are looked for (init-project.ts). */
const COMPANION_EXTENSIONS: readonly string[] = Object.freeze([".ts", ".mts", ".js", ".mjs"] as const);
const COMPANION_BASES: readonly ("tools" | "skills")[] = Object.freeze(["tools", "skills"] as const);

/** What the worker's boot environment fixes for every bridge start. Module-private; see bootEnvironment. */
interface BootEnvironment {
  /** The operator's OMEGA_BRIDGE_ENV_PASSTHROUGH list: undefined (omega dev, or a server that neither names child identities nor sets the list) means a declared name takes the server's value as before. */
  readonly operatorPassthrough: ReadonlySet<string> | undefined;
  /** User variable names explicitly declared to `omega deploy` via `--secret` / `--env` / `--env-file` (OMEGA_BRIDGE_DEPLOY_DECLARED_ENV). */
  readonly deployDeclaredEnv: readonly string[];
  /** The server's own environment as it was at boot. */
  readonly serverEnvironment: Readonly<Record<string, string | undefined>>;
  /** The host configuration (child identity, provisioning paths) from the same boot snapshot: a project's env applied later cannot name or clear a child identity. */
  readonly hostConfiguration: Readonly<Record<string, string>>;
  /** bridgeHostConfiguration of the environment itself, for the proxy secrets below. */
  readonly bootHostConfiguration: Readonly<Record<string, string>>;
  /** The worker's whole environment as it was at boot, for a child started from an explicit launcher. */
  readonly launchEnvironment: Readonly<Record<string, string | undefined>>;
  /** The platform's proxy values, and the password inside a proxy URL: secret to tenant output, so a child that echoes them shows the placeholder. */
  readonly proxyOutputSecrets: readonly string[];
  /** The one name bridgeDataRoot reads. */
  readonly dataRootEnvironment: Readonly<Record<string, string | undefined>>;
}

/**
 * Computes every boot constant of the loader from one environment, reading only `env` and having no side effects. It throws where the
 * module-load computation always threw: a half-set child id pair. `launch` is the worker's launch environment; the default is a copy of `env`.
 */
function bootEnvironment(env: Readonly<Record<string, string | undefined>>, launch: Readonly<Record<string, string | undefined>> = Object.freeze({ ...env })): BootEnvironment {
  const operatorPassthrough = bridgeEnvPassthrough(env, studioLayoutH(env));
  const deployDeclaredEnv: readonly string[] = Object.freeze(bridgeDeployDeclaredEnv(env));
  const serverEnvironment: Readonly<Record<string, string | undefined>> = Object.freeze({ ...env });
  const hostConfiguration: Readonly<Record<string, string>> = Object.freeze(bridgeHostConfiguration(serverEnvironment));
  const bootHostConfiguration: Readonly<Record<string, string>> = Object.freeze(bridgeHostConfiguration(env));
  const proxyOutputSecrets: readonly string[] = Object.freeze(BRIDGE_PROXY_VARIABLES.flatMap((name) => {
    const value = Object.hasOwn(bootHostConfiguration, name) ? bootHostConfiguration[name] : undefined;
    if (value === undefined || value === "") return [];
    return [value, ...bridgeProxyUserinfoSecrets(value)];
  }));
  const dataRootEnvironment: Readonly<Record<string, string | undefined>> = Object.freeze({
    OMEGA_DEPLOY_NAME: Object.hasOwn(env, "OMEGA_DEPLOY_NAME") ? env["OMEGA_DEPLOY_NAME"] : undefined
  });
  return Object.freeze({ operatorPassthrough, deployDeclaredEnv, serverEnvironment, hostConfiguration, bootHostConfiguration, launchEnvironment: launch, proxyOutputSecrets, dataRootEnvironment });
}

/**
 * Read when this module loads in the worker, before any project env is applied, so a project's env can neither set the operator's
 * list nor pass as the server's value, and every bridge start reads this object, not the live process.env.
 */
const BOOT: BootEnvironment = bootEnvironment(process.env, captureHostLaunchEnvironment());

/**
 * Creates the worker's private project loader. The capability is the ONLY input: a forged one is refused by the
 * seam before anything else is read, so no caller-supplied lifecycle, importer or loader port can reach a load.
 */
export function createProtectedProjectLoader(capability: BootstrapCapability): ProtectedProjectLoader {
  return loaderOver(capability, BOOT);
}

/**
 * Test only: a loader over the boot environment computed from `env`, so a test can vary what the worker booted with without re-importing
 * this module. It leaves BOOT and every module-level state alone and does not capture the host launch environment again.
 */
export function createProtectedProjectLoaderForTest(capability: BootstrapCapability, env: Readonly<Record<string, string | undefined>>): ProtectedProjectLoader {
  return loaderOver(capability, bootEnvironment(env));
}

function loaderOver(capability: BootstrapCapability, boot: BootEnvironment): ProtectedProjectLoader {
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  const imports: ProtectedImports = protectedImportsFor(capability);
  const {
    operatorPassthrough: OPERATOR_PASSTHROUGH, deployDeclaredEnv: DEPLOY_DECLARED_ENV, serverEnvironment: SERVER_ENVIRONMENT, hostConfiguration: HOST_CONFIGURATION,
    launchEnvironment: BOOT_LAUNCH_ENVIRONMENT, proxyOutputSecrets: PROXY_OUTPUT_SECRETS, dataRootEnvironment: BOOT_DATA_ROOT_ENVIRONMENT
  } = boot;

  async function load(ticket: BoundaryTicket, source: StudioProjectSource, options: ProtectedProjectLoadOptions): Promise<ProtectedLoadedProject> {
    // The closure-issued ticket is verified before the source or options are read.
    lifecycle.assertLive(ticket, LOAD_STATES);

    /** A user-reachable read or callback: liveness first, then dispatch (checks before/after and on throw). */
    function checked<T>(action: () => T): T {
      lifecycle.assertLive(ticket, LOAD_STATES);
      return imports.callProject(ticket, action);
    }
    /** Every await is re-checked on success and on rejection: revocation dominates both. */
    function after<T>(pending: Promise<T>): Promise<T> {
      return lifecycle.afterAwait(ticket, LOAD_STATES, pending);
    }
    /** Rethrows a boundary refusal unwrapped. The classifier reads own data fields, dispatched (a value may be a Proxy). */
    function fatal(error: unknown): void {
      if (checked((): boolean => isBoundaryFailure(error))) throw error;
    }

    const rootUrl: FileUrl = pathToFileURL(source.root).href, canonicalRoot: string = realpathSync.native(source.root);
    const failures: Map<FileUrl, unknown> = new Map<FileUrl, unknown>();
    const modules: Map<string, ModuleNamespace> = new Map<string, ModuleNamespace>();
    let pythonDebugTaken = false;

    async function importChecked(file: string, route: RouteClass): Promise<ModuleNamespace> {
      const targetFileUrl: FileUrl = pathToFileURL(file).href;
      const fields: LoadEdge = {
        generationId: lifecycle.view().generationId, requestId: lifecycle.ticketRequest(ticket), parentFileUrl: rootUrl,
        targetFileUrl, route, phase: "project", format: formatOf(file)
      };
      const edge: LoadEdge = Object.freeze(fields);
      try {
        return await after(checked((): Promise<ModuleNamespace> => imports.importFile(ticket, edge)));
      } catch (error: unknown) {
        const unsupported: Error | undefined = checked((): Error | undefined => unsupportedSourceOf(error, canonicalRoot)); if (unsupported === undefined) fatal(error); // A project file of a kind Studio does not load is that entry's error; each other refusal is fatal.
        failures.set(targetFileUrl, unsupported ?? error);
        throw unsupported ?? error;
      }
    }

    // Every env (project, then each entry's) is in place before any module runs.
    const environment: StudioEnvironment = new StudioEnvironment();
    const manifestEnv = new Map<string, string>();
    const applyManifestEnv = (env: StudioManifestEnv, by: string): void => {
      const values = readConfinedManifestEnv(env, source.root);
      environment.apply(values, by);
      for (const [name, value] of Object.entries(values)) if (!manifestEnv.has(name)) manifestEnv.set(name, value);
    };
    if (source.env !== undefined) {
      try { applyManifestEnv(source.env, "The project env"); }
      catch (error: unknown) { throw new Error(error instanceof Error ? error.message : String(error)); }
    }
    const inlineExactValues = new Set<string>();
    if (source.langgraphEnv !== undefined) {
      // Under an operator's list an agent process gets an address from the server alone, one that the list names. Without any its key would go to the provider's own.
      const address = OPERATOR_PASSTHROUGH === undefined ? undefined : Object.keys(source.langgraphEnv)
        .find((name) => isAgentAddress(name) && !(OPERATOR_PASSTHROUGH.has(name) && isProviderSetting(name) && ownValue(SERVER_ENVIRONMENT, name) !== undefined));
      if (address !== undefined) throw new Error(`The env of langgraph.json sets ${address}, and this server's operator decides where an agent's calls go. Set ${address} for the server and name it in ${BRIDGE_ENV_PASSTHROUGH_VARIABLE}, or leave it out of that env.`);
      // Staged, never applied: a langgraph.json env (inline map or dotenv file) is for its agent process alone, so no other
      // child, tool subprocess or later spawn of this process inherits it. It is declared, so it is masked like any other.
      environment.stage(source.langgraphEnv, "LangGraph env");
      // The shell wins; announce declared and effective values before the first import (the redactor applies its floor).
      const effective = Object.fromEntries(Object.keys(source.langgraphEnv)
        .filter((name) => !isAgentAddress(name) && Object.hasOwn(process.env, name) && typeof process.env[name] === "string")
        .map((name) => [name, process.env[name]!]));
      environment.apply(effective, "LangGraph effective env");
      for (const [name, value] of [...Object.entries(source.langgraphEnv), ...Object.entries(effective)]) {
        for (const secret of variableSecrets(name, value)) inlineExactValues.add(secret);
      }
    }
    const envErrors: Map<string, StudioEntryLoadError> = new Map<string, StudioEntryLoadError>();
    for (const declaration of source.declarations) {
      if (declaration.type !== "module" || declaration.env === undefined) continue;
      try { applyManifestEnv(declaration.env, `Entry "${declaration.id}"`); }
      catch (error: unknown) { envErrors.set(declaration.id, entryLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })); }
    }
    // The variables as they stand before any project code can write to them, and before this session's keys are sent again.
    followSessionModelKeys(manifestEnv);
    // The values the PROJECT supplied (manifest env, entry env, langgraph.json env and its env file), captured before any bridge
    // runs: a value the loader later copies from this process's environment for a bridge (requiredEnv/optionalEnv) is staged
    // too, but it is the server's, and under an operator limit it reaches a child only through the operator's list.
    const projectOwn: Readonly<Record<string, string>> = Object.freeze(environment.projectValues());
    const keptBackSaid = new Set<string>(); // once for each load, also with several agent processes
    const exactValues: readonly string[] = Object.freeze([...inlineExactValues]);
    const announceSecrets = (values: readonly string[]): Promise<void> => exactValues.length === 0
      ? options.beforeImport(values) : options.beforeImport(values, exactValues);
    const announced: readonly string[] = Object.freeze(environment.secretValues());
    await after(checked((): Promise<void> => announceSecrets(announced)));
    const outputSecrets = options.secrets ?? new StudioSecretValues();
    outputSecrets.add(PROXY_OUTPUT_SECRETS, PROXY_OUTPUT_SECRETS);

    async function jsonCompanion(): Promise<Companion | undefined> {
      if (source.source !== "fallback") return undefined;
      const specs: unknown[] = [];
      for (const declaration of source.declarations) {
        if (declaration.type !== "json") continue;
        // Explicit capabilities preserve omega run's declared/stubbed contract; no companion code is imported for them.
        if (existsSync(path.join(path.dirname(declaration.filePath), PROJECT_CAPABILITIES_FILENAME))) continue;
        try { specs.push(readProjectJson(declaration.filePath)); } catch { /* that entry reports its JSON error */ }
      }
      if (specs.length === 0) return undefined;
      const tools: ToolDefinition[] = [];
      const skills: SkillManifest[] = [];
      for (const base of COMPANION_BASES) {
        const file: string | undefined = companionFile(source.root, base);
        if (file === undefined) continue;
        let module: ModuleNamespace;
        try { module = await importChecked(file, "companion"); }
        catch (error: unknown) {
          fatal(error);
          const shown: string = `./${path.basename(file)}`;
          return { ok: false, error: (entryId: string): StudioEntryLoadError => checked((): StudioEntryLoadError => importLoadError(error, { id: entryId, module: shown, root: source.root })) };
        }
        const loaded: ModuleNamespace = module;
        checked((): void => {
          for (const value of Object.values(loaded)) {
            if (base === "tools") collectTools(value, tools); else collectSkills(value, skills);
          }
        });
        lifecycle.assertLive(ticket, LOAD_STATES);
      }
      const providers: ProviderRegistry = modelProviders(specs);
      const app = (studio: StudioRuntimeHooks): unknown => createOmega({
        providers, ...(tools.length === 0 ? {} : { tools }), ...(skills.length === 0 ? {} : { skills: skillRegistryOf(skills) }), ...studio
      });
      const companionModule: ModuleNamespace = { app };
      return { ok: true, module: companionModule };
    }

    /**
     * A user module's `app` factory runs inside a kind callback that turns its throw into an entry diagnostic
     * (kinds/workflow.ts callAppFactory). The guard forwards the call unchanged and records a boundary refusal
     * thrown by it, so that refusal stays fatal. Other kinds' internal conversions are a disclosed residual.
     */
    function guardFactory(declaration: StudioEntryDeclarationSource, module: ModuleNamespace): FactoryGuard {
      const guard: FactoryGuard = { module, refusal: undefined };
      const factory: unknown = declaration.type === "module" ? checked((): unknown => module["app"]) : undefined;
      if (typeof factory !== "function") return guard;
      const target: (...args: unknown[]) => unknown = factory as (...args: unknown[]) => unknown;
      const guardedApp: (this: unknown, ...args: unknown[]) => unknown = function guardedAppFactory(this: unknown, ...args: unknown[]): unknown {
        try { return Reflect.apply(target, this, args); }
        catch (error: unknown) {
          if (guard.refusal === undefined && checked((): boolean => isBoundaryFailure(error))) guard.refusal = error as BoundaryFailure;
          throw error;
        }
      };
      // The kind reads companion exports from this copy; the original namespace stays the module of record.
      guard.module = checked((): ModuleNamespace => ({ ...module, app: guardedApp }));
      return guard;
    }

    async function loadEntry(declaration: StudioEntryDeclarationSource, companion: Companion | undefined): Promise<StudioProjectEntry> {
      if (declaration.type === "invalid") return failed(declaration, { code: "invalid_entry", message: declaration.message, hint: null });
      const kind: StudioEntryKind | undefined = studioEntryKind(declaration.kind);
      if (kind === undefined) {
        return failed(declaration, {
          code: "unsupported_kind",
          message: `Entry "${declaration.id}" has kind "${declaration.kind}"; this omega dev serves ${STUDIO_ENTRY_KINDS.map((item: StudioEntryKind): string => item.kind).join(", ")}.`,
          hint: null
        });
      }
      let module: ModuleNamespace;
      let value: unknown;
      let exportName: string;
      if (declaration.type === "json") {
        try { value = readProjectJson(declaration.filePath); }
        catch (error: unknown) {
          return failed(declaration, { code: "module_failed", message: `${declaration.module} is not valid JSON: ${jsonParseReason(error)}`, hint: `Fix the JSON syntax in ${declaration.module}` });
        }
        // An omega init project's declared tools and skills, as omega run registers them.
        try { module = jsonEntryModule(declaration.filePath, source.root, value); }
        catch (error: unknown) { return failed(declaration, entryLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })); }
        if (module["runtime"] === undefined && companion !== undefined) {
          if (!companion.ok) return failed(declaration, companion.error(declaration.id));
          module = companion.module;
        }
        exportName = "(file)";
      } else {
        if (!existsSync(declaration.modulePath)) {
          return failed(declaration, {
            code: "module_not_found",
            message: `Entry "${declaration.id}": module ${declaration.module} was not found.`,
            hint: "Module paths in omega.studio.json are relative to the manifest."
          });
        }
        let imported: ModuleNamespace;
        try { imported = await importChecked(declaration.modulePath, "entry"); }
        catch (error: unknown) {
          fatal(error);
          return failed(declaration, checked((): StudioEntryLoadError => importLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })));
        }
        lifecycle.assertLive(ticket, LOAD_STATES);
        // `--workflow` keeps its rule: the `workflow` export, else the default export.
        const name: string = source.source === "workflow" && checked((): unknown => imported["workflow"]) === undefined ? "default" : declaration.export;
        const present: boolean = checked((): boolean => name in imported && imported[name] !== undefined);
        if (!present) {
          const available: string[] = checked((): string[] => Object.keys(imported).filter((key: string): boolean => key !== "__esModule"));
          return failed(declaration, {
            code: "export_not_found",
            message: `Entry "${declaration.id}": ${declaration.module} has no export "${name}".`,
            hint: available.length === 0 ? null : `It exports ${available.map((key: string): string => `\`${key}\``).join(", ")}.`
          });
        }
        module = imported;
        value = checked((): unknown => imported[name]);
        exportName = name;
      }
      const entryModule: ModuleNamespace = module;
      const entryValue: unknown = value;
      const where: string = declaration.type === "json" ? declaration.module : `${declaration.module}#${exportName}`;
      if (!checked((): boolean => kind.matches(entryValue))) {
        const actual: string | undefined = checked((): string | undefined => recognisedEntryKind(entryValue));
        return failed(declaration, {
          code: "kind_mismatch",
          message: `Entry "${declaration.id}" is declared as a ${kind.kind}, but ${where} is ` +
            `${actual === undefined ? "not an entry Studio knows" : `a ${actual}`}.` +
            (actual === undefined ? checked((): string => modelObjectHint(entryValue)) : ""),
          hint: null
        });
      }
      let guard: FactoryGuard | undefined;
      let body: StudioEntryBody;
      try {
        const created: FactoryGuard = guardFactory(declaration, entryModule);
        guard = created;
        body = checked((): StudioEntryBody => kind.load(entryValue, { module: created.module, where, baseDir: source.root }));
      } catch (error: unknown) {
        fatal(error);
        const refusal: BoundaryFailure | undefined = guard?.refusal;
        if (refusal !== undefined) throw refusal;
        return failed(declaration, checked((): StudioEntryLoadError => entryLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })));
      }
      const swallowed: BoundaryFailure | undefined = guard?.refusal;
      if (swallowed !== undefined) throw swallowed;
      const loadedBody: StudioEntryBody = body;
      const id: string = source.source === "workflow" ? checked((): string => workflowEntryId(loadedBody)) : declaration.id;
      modules.set(id, entryModule);
      const label: string = declaration.type === "module" && declaration.label !== undefined ? declaration.label : checked((): string => defaultLabel(loadedBody, id));
      const inputSchema: JsonObject | undefined = declaration.type === "module" && declaration.inputSchema !== undefined
        ? declaration.inputSchema
        : workflowDeclaredInputSchema(loadedBody);
      return {
        id, kind: kind.kind, label,
        source: { module: declaration.module, export: declaration.type === "json" ? null : exportName },
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(declaration.type === "module" && declaration.presetDeclarations !== undefined ? { presetDeclarations: declaration.presetDeclarations } : {}),
        body: loadedBody
      };
    }

    /**
     * One `bridge` key: Studio starts its process (no shell, a working directory inside the project, variables passed by
     * name only: @omega/studio-adapter-bridge process.ts), waits for it to answer, and reads describe. Each described entry
     * becomes an entry; one the process could not load keeps its own load error, as a module entry does. A process that
     * does not start, exits or breaks the protocol is ONE load error, listed under the bridge's id. Nothing is imported
     * into this worker: the agent's code runs in that process only. An id another entry already has refuses the bridge.
     */
    async function loadBridge(bridge: BridgeSource, used: ReadonlySet<string>): Promise<readonly StudioProjectEntry[]> {
      const failedBridge = (loadError: StudioEntryLoadError): StudioProjectEntry => ({
        id: used.has(bridge.id) ? `${bridge.id}-process` : bridge.id, kind: BRIDGE_ENTRY_KIND, label: bridge.id,
        source: { module: bridge.module, export: null }, loadError
      });
      const kind: StudioEntryKind | undefined = studioEntryKind(BRIDGE_ENTRY_KIND);
      if (kind === undefined) return [failedBridge({ code: "unsupported_kind", message: `${bridge.module}: this omega dev does not start agent processes.`, hint: null })];
      const nodeDiscovery = isNodeDiscoveryBridge(bridge);
      const pythonDebugClaim = (): StudioPythonDebug | undefined => {
        if (pythonDebugTaken) return undefined;
        const requested = parseStudioPythonDebug(process.env[STUDIO_PYTHON_DEBUG_VARIABLE]);
        if (requested !== undefined) pythonDebugTaken = true;
        return requested;
      };
      const automatic = nodeDiscovery || isPythonDiscoveryBridge(bridge);
      const selectedNodeLangGraph = !automatic && (source.langgraphSelection?.config === bridge.module
        || source.langgraphSelections?.some((selection) => selection.config === bridge.module) === true);
      const explicitDeployDeclared = selectedNodeLangGraph
        ? DEPLOY_DECLARED_ENV.filter((name) => bridgeVariableProblem(name) === undefined && !/^(?:PYTHON|NODE_)/i.test(name))
        : [];
      const declaredBridge = explicitDeployDeclared.length > 0
        ? { ...bridge, env: [...new Set([...bridge.env, ...explicitDeployDeclared])].sort() }
        : bridge;
      const useStagedEnvironment = automatic || selectedNodeLangGraph;
      // The shell's value, else the langgraph.json env value staged for this process (never in process.env).
      const stagedEnv = environment.staged();
      // Both launch paths read the same explicit environment: the boot environment plus the project's applied names and the accepted session
      // writes, never a value project code assigned to process.env after boot.
      const session = workerSessionEnvironment(), typed = workerTypedKeys();
      const childEnvironment = bridgeChildEnvironment({ launch: BOOT_LAUNCH_ENVIRONMENT, applied: environment.appliedValues(), session });
      // A key typed into Studio was given to Omega for the provider, so it does not go to an address that the env of langgraph.json chose
      // (no other env of a project can hold one). The person sends it there by putting it beside the address or into the shell.
      const keptBack = new Map<string, string>(PROVIDER_KEY_SETTINGS.flatMap(({ keys, address }) => {
        const chosen = address.find((name) => {
          const value = Object.hasOwn(childEnvironment, name) ? undefined : ownValue(projectOwn, name)?.trim();
          return value !== undefined && value !== "" && (otherHostOf(name, value) !== undefined || !URL.canParse(value));
        });
        return chosen === undefined ? [] : keys.filter((key) => typed.has(key)).map((key): [string, string] => [key, chosen]);
      }));
      for (const [key, name] of keptBack) {
        const line = `${key} typed into Studio is not given to this project: its env in langgraph.json sends it to ${otherHostOf(name, projectOwn[name]) ?? "another address"} (${name}). To send it there, put the key beside that address, or set it in the shell where you start omega.\n`;
        if (ownValue(projectOwn, key) === undefined && !keptBackSaid.has(line)) { keptBackSaid.add(line); process.stderr.write(line); }
      }
      const valueOf = (name: string): string | undefined => keptBack.has(name) ? ownValue(projectOwn, name) : Object.hasOwn(childEnvironment, name)
        ? childEnvironment[name] : Object.hasOwn(stagedEnv, name) ? stagedEnv[name] : undefined;
      // A provider's key brings the address and the settings that are set beside it (studio-adapter-bridge provider-settings.ts): without its
      // address the child would send it to the provider's own one. Under an operator's list this is about the server's keys on that list alone.
      const listed = OPERATOR_PASSTHROUGH;
      const hostValue = (name: string): string | undefined => listed === undefined ? valueOf(name) : ownValue(SERVER_ENVIRONMENT, name);
      // What this loader adds comes from the same place as the key. A name that the project gives itself, and the shell does not, is the project's own.
      // What an adapter asks for by name (LangGraph asks for OPENAI_BASE_URL) is handed on as it always was, whoever has the key.
      const projectGives = (name: string): boolean => ownValue(projectOwn, name) !== undefined && (keptBack.has(name) || ownValue(BOOT_LAUNCH_ENVIRONMENT, name) === undefined);
      const hostKey = (name: string): boolean => listed === undefined ? !projectGives(name) : listed.has(name) && hostValue(name) !== undefined;
      /**
       * The settings among a provider's that are not added to `names`: those for a key that the project has itself while none of the shell's goes to
       * it, and the addresses where the project has one of its own, whoever gives the key (on a server with an operator's list the server's stands). `own` is what the project set while it loaded.
       */
      const keptOut = (names: readonly string[], own: Readonly<Record<string, string | null>>): ReadonlySet<string> => {
        const has = (name: string): boolean => Object.hasOwn(own, name) || projectGives(name);
        const handed = (name: string): boolean => names.includes(name) && hostKey(name) && (hostValue(name) ?? "") !== "";
        // The provider's own library reads the first name of an address only, so another one that the project has does not make up for it.
        const rows = PROVIDER_KEY_SETTINGS.map(({ keys, address, beside }) => {
          const all = [...address, ...(beside ?? [])], goes = keys.some(handed);
          const kept = listed === undefined ? address.filter((name) => has(name) || has(address[0]!)) : [];
          return { along: goes ? all.filter((name) => !kept.includes(name)) : [], out: !goes && keys.some(has) ? all : kept };
        });
        const wanted = new Set(rows.flatMap(({ along }) => along)), out = rows.flatMap((row) => row.out);
        return new Set(out.filter((name) => !wanted.has(name) && !projectGives(name)));
      };
      // What this loader adds to the names that the project and its lists give.
      const added = new Set<string>();
      // Of a provider's address the server's own value goes along when the operator lists its name; a project's value of it stays refused.
      const refusedName = (name: string): boolean => refusedChildName(name)
        && !(isProviderSetting(name) && (listed?.has(name) === true || added.has(name)) && hostValue(name) !== undefined);
      const childEnvironmentOf = (names: readonly string[], list: ReadonlySet<string>): ReturnType<typeof projectChildEnvironment> =>
        projectChildEnvironment({ base: SERVER_ENVIRONMENT, declared: names, project: projectOwn, server: SERVER_ENVIRONMENT, passthrough: new Set([...list, ...added]), refused: refusedName });
      /** The command, with what the bridge is told of its variables: the names whose value is no secret as a whole, and the parts that are (process.ts, `hidden`). */
      const withSecrets = (command: BridgeSource, variables: Readonly<Record<string, string | undefined>>): BridgeSource => {
        const ordinary: string[] = [], secretParts: string[] = [];
        for (const name of command.env) {
          const value = ownValue(variables, name) ?? "", secrets = variableSecrets(name, value);
          if (value !== "" && !secrets.includes(value)) ordinary.push(name);
          secretParts.push(...secrets.filter((secret) => secret !== value));
        }
        return ordinary.length + secretParts.length === 0 ? command : Object.assign({}, command, { ordinary, secretParts });
      };
      // One line for each start of omega, not for each save, and not again when the process is started with one more key.
      const said = new Set<string>();
      const sayOnce = (text: string): void => {
        if (String(lifecycle.view().generationId) !== "1" || said.has(text)) return;
        said.add(text);
        process.stderr.write(`${text}\n`);
      };
      /**
       * `names` with what belongs to the keys among them. `bridge.env` and an operator's list are exact as they are written: when one names a
       * key and not its address, `omega serve` starts the agent with just that and says where the key goes, and on a person's own machine
       * (omega dev) the address goes along. Another setting that such a list leaves out is said in one line. Nothing here says a value.
       * `own` is what the project set while it loaded, undefined when it has not been loaded yet.
       */
      const withSettings = (names: readonly string[], out: ReadonlySet<string> = new Set(), own?: Readonly<Record<string, string | null>>): readonly string[] => {
        const env = [...names];
        const add = (name: string): void => { if (!env.includes(name)) { env.push(name); added.add(name); } };
        if (automatic || selectedNodeLangGraph) for (const name of providerSettingsBeside(env.filter(hostKey), hostValue)) if ((listed === undefined || listed.has(name)) && !out.has(name)) add(name);
        const child = listed === undefined ? undefined : childEnvironmentOf(env, listed).env;
        // Of an address only the one that is set here counts: a project may have written another one beside the server's key.
        const given = (name: string): string | undefined => {
          const value = child === undefined ? (env.includes(name) ? valueOf(name) : undefined) : ownValue(child, name);
          return isProviderAddress(name) && value !== hostValue(name) ? undefined : value;
        };
        for (const { key, address, settings, libraryReads } of keysWithoutTheirSettings(env.filter(hostKey), given, (name) => out.has(name) ? undefined : hostValue(name))) {
          if (address !== undefined && options.served === true) {
            // Only the server's log says what the operator's list holds: an entry's words are shown to the project.
            const lacks: NameList[] = [];
            if (listed !== undefined && !listed.has(address.name)) lacks.push({ name: BRIDGE_ENV_PASSTHROUGH_VARIABLE, names: [...listed] });
            if (!(automatic || selectedNodeLangGraph) && !names.includes(address.name)) lacks.push({ name: "bridge.env", names });
            // A project may have an address of its own beside the server's key: in its manifest, or one that it loads itself.
            const written = otherHostOf(address.name, child === undefined ? undefined : ownValue(child, address.name));
            const loaded = own !== undefined && Object.hasOwn(own, address.name) ? own[address.name] ?? "an address of this project" : undefined;
            const { message, hint } = addressLeftOut(lacks, key, { name: address.name, home: written ?? loaded ?? address.home }, written !== undefined || own !== undefined);
            sayOnce(`omega serve: ${message} ${hint}`);
          } else if (address !== undefined) { add(address.name); added.add(address.name); }
          if (settings.length > 0) sayOnce(`omega: the agent process gets ${key} without ${settings.join(", ")}, set here beside it${libraryReads === undefined ? "" : `; the provider's own library reads only ${libraryReads} for the address`}`);
        }
        return env;
      };
      /** An address that the person has set, but not named for this project, or that takes the place of the project's own: one line says that it is used. */
      const sayAddresses = (names: readonly string[]): void => {
        for (const name of names) {
          const replaces = ownValue(projectOwn, name) !== undefined && ownValue(projectOwn, name) !== hostValue(name);
          const host = (bridge.env.includes(name) && !replaces) || ownValue(BOOT_LAUNCH_ENVIRONMENT, name) === undefined ? undefined : otherHostOf(name, hostValue(name));
          if (host !== undefined && (listed === undefined || listed.has(name) || added.has(name))) sayOnce(`${name} from ${options.served === true ? "this server's environment" : "your shell"} is used: calls go to ${host}.`);
        }
      };
      /** The project's own address with a key from here is what the person wrote down: one line says both. */
      const sayOwnAddresses = (names: readonly string[], own: Readonly<Record<string, string | null>>): void => {
        // Under an operator's list withSettings names it for a discovered agent.
        if (listed === undefined || !automatic) for (const { keys, address, home } of PROVIDER_KEY_SETTINGS) {
          const key = keys.find((name) => names.includes(name) && hostKey(name) && (hostValue(name) ?? "") !== "" && ownValue(BOOT_LAUNCH_ENVIRONMENT, name) !== undefined);
          const name = key === undefined ? undefined : address.find((item) => (Object.hasOwn(own, item) && (!names.includes(item) || !automatic)) || projectGives(item));
          if (name === undefined) continue;
          const host = Object.hasOwn(own, name) ? own[name] ?? undefined : otherHostOf(name, ownValue(projectOwn, name));
          if (host !== undefined && home?.includes(host) !== true) sayOnce(`${key} from ${options.served === true ? "this server's environment" : "your shell"} goes to ${host}, the ${name} of this project${name === address[0] ? "" : `; the provider's own library reads only ${address[0]!} for the address`}.`);
        }
      };
      /** A key of the project's own stays at the provider's own address although another one is set here: one line says which one it is. */
      const sayOwnKeys = (names: readonly string[], own: Readonly<Record<string, string | null>>): void => {
        const has = (name: string): boolean => Object.hasOwn(own, name) || projectGives(name);
        const gets = (name: string): boolean => names.includes(name) && (listed === undefined || listed.has(name) || added.has(name)) && (hostValue(name) ?? "").trim() !== "";
        for (const { keys, address, home } of PROVIDER_KEY_SETTINGS) {
          const key = keys.find(has), left = address.find((name) => otherHostOf(name, hostValue(name)) !== undefined);
          if (key === undefined || left === undefined || home === undefined || address.some((name) => has(name) || gets(name)) || keys.some((name) => gets(name) && hostKey(name))) continue;
          sayOnce(`${key} of this project goes to ${home[0]!}: ${left} is set only in ${options.served === true ? "this server's environment" : "your shell"} and is not used with it. To use it, put ${left} beside the key.`);
        }
      };
      const declared = withSettings(declaredBridge.env);
      const effectiveBridge = added.size === 0 ? declaredBridge : { ...declaredBridge, env: [...declared].sort() };
      const osEnvironment: Record<string, string> = Object.create(null) as Record<string, string>;
      if (useStagedEnvironment) for (const name of [...BRIDGE_PASSED_VARIABLES, ...effectiveBridge.env]) {
        const value = valueOf(name);
        if (value !== undefined) osEnvironment[name] = value;
      }
      // A project is started once to learn the names it wants and again with them: the bridge's line on LangGraph releases is shown once.
      let saidOfLangGraph: string | undefined;
      const once = (text: string): string => text.replace(/^LangGraph: this project has .*\n/m, (line) => { if (line === saidOfLangGraph) return ""; saidOfLangGraph = line; return line; });
      // One listener per session: only the first Python child that serves takes --debug-port; a later one gets none (never a port clash).
      async function begin(asked: BridgeSource, variables: Readonly<Record<string, string | undefined>>, debug?: StudioPythonDebug): Promise<BridgeStart> {
        // A failed run shows its whole error in the terminal of omega dev; every other output gets its kind and place alone (tellFailure of the Node runtime).
        const command = isOwnNodeRuntime(asked) ? { ...asked, argv: [...asked.argv, options.dev === true ? "--errors=whole" : "--errors=short"] } : asked;
        lifecycle.assertLive(ticket, LOAD_STATES);
        // Add current values to the live session source; never snapshot away rotated-out exact values.
        outputSecrets.add([...environment.secretValues(), ...command.env.flatMap((name) => {
          const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
          return typeof value !== "string" ? [] : variableSecrets(name, value);
        })], exactValues);
        const output = { stdout: new StudioStreamRedactor(outputSecrets), stderr: new StudioStreamRedactor(outputSecrets) };
        const write = (text: string): void => { const shown = once(text); if (shown !== "") process.stderr.write(shown); };
        // Under an operator limit, a declared name takes the server's value only when the operator lists it, else the project's own value.
        const limited = OPERATOR_PASSTHROUGH === undefined ? undefined
          : childEnvironmentOf(command.env, OPERATOR_PASSTHROUGH);
        if (limited !== undefined) process.stderr.write(`omega: an agent process's environment left out ${limited.dropped} declared environment name${limited.dropped === 1 ? "" : "s"} (not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n`);
        // The host configuration comes from the boot snapshot alone: its names are taken out of the environment handed over (the
        // bridge start reads a child identity from both), so a later write to this process's environment cannot name one.
        const given: Readonly<Record<string, string | undefined>> = limited?.env ?? variables;
        const liveHost = Object.keys(bridgeHostConfiguration(given));
        let handed = given;
        if (liveHost.length > 0) {
          const copy: Record<string, string | undefined> = { ...given };
          for (const name of liveHost) delete copy[name];
          handed = copy;
        }
        const pending = startBridge({
          source: withSecrets(command, variables), root: source.root, dataRoot: bridgeDataRoot(source.root, BOOT_DATA_ROOT_ENVIRONMENT), environment: handed, relayEnvironment: BOOT_LAUNCH_ENVIRONMENT,
          hostConfiguration: HOST_CONFIGURATION,
          ...(debug === undefined ? {} : { debug }),
          output: (text, pipe = "stdout") => write(output[pipe].push(text)),
          outputClosed: () => { write(output.stdout.flush()); write(output.stderr.flush()); }
        }).then((result) => {
          if (result.ok) {
            liveBridges.add(result.process);
            void result.process.exited.then(() => liveBridges.delete(result.process));
          }
          return result;
        });
        try { return await after(pending); }
        catch (error: unknown) {
          // Revocation must not leave the just-described child running, even if its start settles later.
          void pending.then((result) => { if (result.ok) result.process.stop(); }, () => undefined);
          throw error;
        }
      }
      // Python children only: a JavaScript bridge (Node discovery, or an explicit node/bun/deno/npm launcher) never takes --debug-port, so a Python bridge loaded after it still can. A discovery probe that is restarted with the declared variables never listens; the child that stays does.
      if (!automatic) sayAddresses(effectiveBridge.env);
      const debugWanted = isJavaScriptBridge(effectiveBridge) ? undefined : pythonDebugClaim();
      let started: BridgeStart = await begin(effectiveBridge, useStagedEnvironment ? osEnvironment : childEnvironment, automatic ? undefined : debugWanted);
      if (!started.ok) return [failedBridge(started.loadError)];
      if (!automatic) {
        const own = ownEnvironmentOf(started.values.map((value) => value.entry));
        sayOwnAddresses(effectiveBridge.env, own);
        sayOwnKeys(effectiveBridge.env, own);
      }
      // Under an operator limit, a required name is checked against the value the child gets: the server's when the operator lists it,
      // else the project's own (a value only the server sets, off the operator's list, is missing).
      const childValueOf = (name: string): string | undefined => OPERATOR_PASSTHROUGH === undefined ? valueOf(name)
        : refusedName(name) ? undefined
        : (OPERATOR_PASSTHROUGH.has(name) || added.has(name) ? ownValue(SERVER_ENVIRONMENT, name) : undefined) ?? ownValue(projectOwn, name);
      /** Why the agents' names cannot be given to their process, or undefined when they can. */
      const problem = (names: readonly string[]): string | undefined => {
        if (names.length > BRIDGE_MAX_VARIABLES) return "requiredEnv/optionalEnv list too many variable names";
        for (const name of names) {
          const refused = bridgeVariableProblem(name)
            ?? (/^PYTHON/i.test(name) ? `requiredEnv/optionalEnv refuse ${name}; the ${nodeDiscovery ? "Node" : "Python"} launcher removes PYTHON* variables` : undefined)
            ?? (nodeDiscovery && /^NODE_/i.test(name) ? `requiredEnv/optionalEnv refuse ${name}; the Node launcher removes NODE_* variables` : undefined)
            ?? (!nodeDiscovery && pythonBridgeRuntimeVariableProblem(name) !== undefined ? `requiredEnv/optionalEnv refuse ${pythonBridgeRuntimeVariableProblem(name)}` : undefined);
          if (refused !== undefined) return refused;
        }
        return undefined;
      };
      /** The one step that gives the project the variable `name`, which it does not have. `handed`: an agent names it, so Omega hands it on. */
      const stepFor = (name: string, handed = isProviderKey(name) && !selectedNodeLangGraph): string => {
        if (problem([name]) !== undefined) return "Omega never gives an agent process a variable of this name, as with every OMEGA_* and FI_* one; read it under another name.";
        if ((ownValue(BOOT_DATA_ROOT_ENVIRONMENT, "OMEGA_DEPLOY_NAME") ?? "") !== "") return `give it to the deployment with omega deploy --secret ${name}.`;
        if (OPERATOR_PASSTHROUGH !== undefined) return "this server does not give it to the project; its operator can list it in OMEGA_BRIDGE_ENV_PASSTHROUGH.";
        const there = Boolean(valueOf(name)), listed = existsSync(path.join(source.root, "langgraph.json"));
        // A name that langgraph.json gives already lacks only its value.
        if (!there && (handed || (source.langgraphEnv !== undefined && Object.hasOwn(source.langgraphEnv, name)))) return "set it in the shell where you start omega, and start omega again.";
        const place = `add "${name}": "" to "env" in langgraph.json, or the line ${name}= to the file that "env" names`;
        if (!there) return listed ? `set it in the shell where you start omega, ${place}, and start omega again.` : "load it in the project, for example from a .env file.";
        const why = selectedNodeLangGraph ? "a JavaScript graph gets only the names that langgraph.json gives it" : "only model providers' keys reach a project by themselves";
        return listed ? `it is set in your shell, but ${why}; ${place}, and save.`
          : "it is set in your shell, but only model providers' keys reach a project by themselves; load it in the project, for example from a .env file.";
      };
      const values = (): readonly BridgeEntryValue[] => started.ok ? started.values : [];
      const loaded = (): readonly BridgeEntryValue["entry"][] => values().flatMap(({ entry }) => entry.loadError === undefined ? [entry] : []);
      // Each file and each graph of the project loads by itself. One that did not load names in `requiredEnv` the key that it asked for meanwhile:
      // what the agents that did load need is not in question then. The project is started again with such a key, and with what is set beside
      // it: only a key of the providers' list, or a name given to this deployment, and only when it has a value here.
      const askedWhileLoading = (): readonly string[] => [...new Set(values().flatMap(({ entry }) => entry.loadError === undefined ? [] : entry.requiredEnv.slice(0, 1)))]
        .filter((name) => !running.env.includes(name) && (isProviderKey(name) || DEPLOY_DECLARED_ENV.includes(name)) && problem([name]) === undefined && (childValueOf(name) ?? "") !== "");
      // `running` is the command of the process that is there, `handedOn` what it was started with. An entry that needs a name which nobody gives
      // stands in `lacking`.
      let running = effectiveBridge;
      let handedOn: Readonly<Record<string, string>> = osEnvironment;
      let lacking: ReadonlyMap<string, string> = new Map();
      for (let round = 1, keyStarts = 0; automatic; round += 1) {
        for (let keys = askedWhileLoading(); keys.length > 0 && keyStarts < LOADING_KEYS_MAX; keys = askedWhileLoading()) {
          keyStarts += 1;
          const wanted = [...running.env, ...keys], own = ownEnvironmentOf(started.values.map((value) => value.entry)), env = withSettings(wanted, keptOut(wanted, own), own);
          started.process.stop();
          await after(started.process.exited);
          const given = env.flatMap((name): [string, string][] => { const value = valueOf(name); return value === undefined ? [] : [[name, value]]; });
          // Masked before the process has them, as the selected names below.
          environment.declareValues(given.flatMap(([name, value]) => variableSecrets(name, value)));
          const secrets: readonly string[] = Object.freeze(environment.secretValues());
          await after(checked((): Promise<void> => announceSecrets(secrets)));
          handedOn = { ...handedOn, ...Object.fromEntries(given) };
          running = { ...effectiveBridge, env: [...env].sort() };
          started = await begin(running, handedOn, round === 1 ? undefined : debugWanted);
          if (!started.ok) return [failedBridge(started.loadError)];
        }
        const listedBy = (field: "requiredEnv" | "optionalEnv"): string[] => [...new Set(loaded().flatMap((entry) => entry[field] ?? []))].sort();
        const refuse = (message: string, hint: string | null = null): readonly StudioProjectEntry[] => {
          if (started.ok) started.process.stop();
          return [failedBridge({ code: "env_unreadable", message, hint })];
        };
        const required = listedBy("requiredEnv");
        const optional = listedBy("optionalEnv");
        const adapterNames = [...new Set([...required, ...optional])].sort();
        const invalid = problem(adapterNames);
        if (invalid !== undefined) return refuse(invalid);
        // Operator-declared deployment `--secret` / `--env` / `--env-file` names (passed via
        // OMEGA_BRIDGE_DEPLOY_DECLARED_ENV): merge every safe name as optional so deployed graphs
        // receive the variables the operator explicitly deployed them with, while platform/runtime
        // variables remain scrubbed by `problem(...)` and output values remain masked.
        const deployDeclared = DEPLOY_DECLARED_ENV.filter(
          (name) => problem([name]) === undefined && !required.includes(name) && !optional.includes(name)
        );
        const own: Readonly<Record<string, string | null>> = ownEnvironmentOf(started.values.map((value) => value.entry));
        // A framework that runs models of any provider gets the key of each one on the list that is set, but none of a provider for which the project
        // has a key itself: that one stays the one that is used. `missingEnv` names a key that an agent's model has not got.
        const described = started.values.map((value) => entryEnvironment(value.entry)), anyProvider = described.some((entry) => entry.anyProvider === true);
        const wanted = [...(anyProvider ? PROVIDER_KEY_SETTINGS.filter(({ keys }) => !keys.some((key) => Object.hasOwn(own, key) || projectGives(key))).flatMap(({ keys }) => keys) : []),
          ...described.flatMap((entry) => entry.missingEnv ?? []).filter(isProviderKey)].filter((name) => childValueOf(name));
        const given = [...new Set([...running.env, ...deployDeclared])], out = keptOut([...adapterNames, ...given, ...wanted], own);
        const asked = [...new Set([...adapterNames, ...deployDeclared, ...wanted])].sort();
        const complete = withSettings([...new Set([...running.env, ...asked])], out, own);
        const names = [...new Set([...asked, ...complete.filter((name) => added.has(name))])].sort();
        const selected: Record<string, string> = Object.create(null) as Record<string, string>;
        const missing: string[] = [];
        for (const name of names) {
          const value = valueOf(name);
          const needed = required.includes(name);
          if (needed && OPERATOR_PASSTHROUGH !== undefined) {
            const given = childValueOf(name);
            if (given === undefined || given === "") { missing.push(name); continue; }
          }
          if (typeof value === "string" && (value !== "" || !needed)) selected[name] = value;
          else if (needed) missing.push(name);
        }
        // An agent that lacks a name says so itself, and the others go on; when all of them do, the project has nothing to start.
        lacking = new Map(loaded().flatMap(({ id, requiredEnv }) => { const name = requiredEnv.find((item) => missing.includes(item)); return name === undefined ? [] : [[id, name]]; }));
        if (missing.length > 0 && lacking.size === started.values.length) return refuse(`Missing required variables: ${missing.join(", ")}`, `This project needs ${missing.join(", ")}: ${stepFor(missing[0]!, true)}`);
        const forwarded = Object.keys(selected);
        const forwardedNames = [...new Set([...running.env, ...forwarded])].sort();
        const forwardingProblem = problem(forwardedNames);
        if (forwardingProblem !== undefined) return refuse(forwardingProblem);
        sayAddresses(forwardedNames);
        sayOwnAddresses(forwardedNames, own);
        sayOwnKeys(forwardedNames, own);
        // A process that has its keys from above, or from the round before, goes on when nothing is added.
        const restarted = running !== effectiveBridge, more = forwarded.some((name) => !running.env.includes(name) && childValueOf(name) !== undefined);
        if (!(restarted ? more : forwarded.length > 0) && (debugWanted === undefined || round > 1)) break;
        const before = new Map(loaded().map((entry) => [entry.id, entry]));
        {
          started.process.stop();
          await after(started.process.exited);
          // Register only selected values, never OS passthrough; no second child before masking acknowledges.
          if (forwarded.length > 0) {
            // A name the host owns (a proxy or CA setting the shell holds) is forwarded from the shell, not written by the project: declare its value for masking and stage the rest.
            const given = Object.entries(selected).filter(([name]) => !added.has(name));
            const hostOwned = given.filter(([name]) => studioHostEnvNameClass(name) !== undefined);
            environment.declareValues(hostOwned.map(([, value]) => value));
            environment.declareValues(Object.entries(selected).flatMap(([name, value]) => variableSecrets(name, value)));
            checked((): void => environment.stage(Object.fromEntries(given.filter(([name]) => studioHostEnvNameClass(name) === undefined)), `${nodeDiscovery ? "Node" : "Python"} bridge requiredEnv/optionalEnv`));
            const selectedSecrets: readonly string[] = Object.freeze(environment.secretValues());
            await after(checked((): Promise<void> => announceSecrets(selectedSecrets)));
          }
          handedOn = { ...handedOn, ...selected };
          started = await begin({ ...bridge, env: forwardedNames }, handedOn, debugWanted);
          if (!started.ok) return [failedBridge(started.loadError)];
          running = { ...bridge, env: forwardedNames };
          const nextRequired = listedBy("requiredEnv");
          const nextOptional = listedBy("optionalEnv");
          const refused = problem([...new Set([...nextRequired, ...nextOptional])]);
          if (refused !== undefined) return refuse(refused);
          // Only an agent that was there before can have changed its names. One whose file loads only now brings its own.
          const changed = (field: "requiredEnv" | "optionalEnv"): boolean => loaded().some((entry) => {
            const was = before.get(entry.id);
            if (was === undefined) return false;
            // A provider's key may move from one list to the other: a project that loads it itself needs none from here, until it gets one.
            const all = (each: BridgeEntryValue["entry"]): readonly string[] => [...each.requiredEnv, ...each.optionalEnv ?? []];
            const names = (each: BridgeEntryValue["entry"]): string => [...new Set(each[field] ?? [])].filter((name) => !(isProviderKey(name) && all(was).includes(name) && all(entry).includes(name))).sort().join("\n");
            return names(entry) !== names(was);
          });
          if (changed("requiredEnv")) return refuse(`requiredEnv changed after restart: ${nextRequired.join(", ")}`);
          if (changed("optionalEnv")) return refuse(`optionalEnv changed after restart: ${nextOptional.join(", ")}`);
        }
        if (round >= LOADING_KEYS_MAX || started.values.every(({ entry }) => before.has(entry.id))) break;
      }
      /** "agent.py line 7 needs OPENAI_API_KEY." with the one step that gives it. */
      const withStep = <E extends { readonly hint: string | null }>(entry: BridgeEntryValue["entry"], error: E): E => {
        const name = entry.requiredEnv[0];
        return name === undefined || error.hint === null ? error : { ...error, hint: `${error.hint.replace(/\.$/u, "")}: ${stepFor(name)}` };
      };
      const clash: BridgeEntryValue | undefined = started.values.find((value: BridgeEntryValue): boolean => used.has(value.entry.id));
      if (clash !== undefined) {
        started.process.stop();
        return [failedBridge({
          code: "invalid_entry", message: `${bridge.module}: its process describes entry "${clash.entry.id}", which omega.studio.json already declares.`,
          hint: "Give one of them another id."
        })];
      }
      return started.values.map((value: BridgeEntryValue): StudioProjectEntry => {
        const shown = {
          id: value.entry.id, kind: BRIDGE_ENTRY_KIND, label: value.entry.label,
          source: { module: bridge.module, export: value.entry.id },
          ...projectEntryDisplayMetadata({ ...value.entry, runtime: started.description.agent })
        };
        const inputSchema = value.entry.inputSchema === undefined ? {} : { inputSchema: value.entry.inputSchema };
        if (value.entry.loadError !== undefined) return { ...shown, loadError: bridgeLoadError(withStep(value.entry, value.entry.loadError), value.hidden) };
        const without = entryEnvironment(value.entry).missingEnv?.[0];
        // It is not kept from running: the project may load the key when a run starts.
        if (without !== undefined) sayOnce(`omega: ${value.entry.id} needs ${without} for its model and does not have it: ${stepFor(without)}`);
        const lacks = lacking.get(value.entry.id);
        if (lacks !== undefined) return { ...shown, loadError: { code: "env_unreadable", message: `Missing required variables: ${lacks}`, hint: `${value.entry.id} needs ${lacks}: ${stepFor(lacks, true)}` } };
        let body: StudioEntryBody;
        try { body = checked((): StudioEntryBody => kind.load(value, { module: {}, where: `${bridge.module}#${value.entry.id}` })); }
        catch (error: unknown) {
          fatal(error);
          return { ...shown, loadError: checked((): StudioEntryLoadError => entryLoadError(error, { id: value.entry.id, module: bridge.module, root: source.root })) };
        }
        const presetDeclarations = value.entry.framework === "langgraph" && value.entry.contextSchema !== undefined
          ? { presetDeclarations: { contextSchema: value.entry.contextSchema } } : {};
        const graphSchemas = value.entry.framework === "langgraph" && value.entry.schemas !== undefined
          ? { graphSchemas: { ...value.entry.schemas } } : {};
        return { ...shown, ...inputSchema, ...presetDeclarations, ...graphSchemas, body };
      });
    }

    const companion: Companion | undefined = await jsonCompanion();
    lifecycle.assertLive(ticket, LOAD_STATES);
    const entries: StudioProjectEntry[] = [];
    for (const declaration of source.declarations) {
      const envError: StudioEntryLoadError | undefined = envErrors.get(declaration.id);
      const entry: StudioProjectEntry = envError === undefined ? await loadEntry(declaration, companion) : failed(declaration, envError);
      lifecycle.assertLive(ticket, LOAD_STATES);
      entries.push(entry);
    }
    // Agents in a process of their own (omega-bridge/1), after every declared entry: the async describe step that a
    // kind's synchronous load cannot take (loadBridge, above).
    const taken: Set<string> = new Set<string>(entries.map((entry: StudioProjectEntry): string => entry.id));
    for (const bridge of source.bridges ?? []) {
      const described: readonly StudioProjectEntry[] = await loadBridge(bridge, taken);
      lifecycle.assertLive(ticket, LOAD_STATES);
      for (const entry of described) { taken.add(entry.id); entries.push(entry); }
    }
    const project: StudioProject = {
      name: source.name, root: source.root, source: source.source, entries, secretValues: environment.secretValues(),
      ...(exactValues.length === 0 ? {} : { exactSecretValues: exactValues }),
      ...(source.skippedConfigs === undefined ? {} : { skippedConfigs: source.skippedConfigs })
    };
    lifecycle.assertLive(ticket, LOAD_STATES);
    return { project, modules, failures };
  }

  return Object.freeze({ load });
}

/** Advisory edge format (the broker evaluates with the format Node resolved and refuses unsupported ones). */
function formatOf(file: string): SourceFormat {
  const extension: string = path.extname(file).toLowerCase();
  if (extension === ".cjs") return "commonjs";
  if (extension === ".cts") return "commonjs-typescript";
  if (extension === ".ts" || extension === ".mts") return "module-typescript";
  return "module";
}

function companionFile(root: string, base: string): string | undefined {
  return COMPANION_EXTENSIONS.map((extension: string): string => path.join(root, `${base}${extension}`)).find((file: string): boolean => existsSync(file));
}

function failed(declaration: StudioEntryDeclarationSource, loadError: StudioEntryLoadError): StudioProjectEntry {
  const exportName: string | null = declaration.type === "module" ? declaration.export : null;
  return {
    id: declaration.id,
    kind: declaration.type === "invalid" ? "unknown" : declaration.kind,
    label: declaration.type === "module" && declaration.label !== undefined ? declaration.label : declaration.id,
    source: { module: declaration.module, export: exportName },
    loadError
  };
}

function defaultLabel(body: StudioEntryBody, id: string): string {
  return body.workflow?.name ?? body.agent?.name ?? id;
}

/** A `--workflow` entry is named after its workflow, when that id can be a path segment. */
function workflowEntryId(body: StudioEntryBody): string {
  const id: string = body.workflow?.id ?? "";
  return STUDIO_ENTRY_ID_PATTERN.test(id) ? id : "workflow";
}

/** Every tool an export holds: one tool, or an array of them (`scaffoldTools`). First of a name wins (init-project.ts). */
function collectTools(value: unknown, into: ToolDefinition[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.execute !== "function") continue;
    if (!into.some((tool: ToolDefinition): boolean => tool.name === item.name)) into.push(item as unknown as ToolDefinition);
  }
}

/** Every skill manifest an export holds: one, or an array of them (`scaffoldSkills`). First of a name wins. */
function collectSkills(value: unknown, into: SkillManifest[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.instructions !== "string") continue;
    if (!into.some((skill: SkillManifest): boolean => skill.name === item.name)) into.push(item as unknown as SkillManifest);
  }
}

function skillRegistryOf(skills: readonly SkillManifest[]): SkillRegistry {
  const registry: SkillRegistry = new SkillRegistry();
  for (const skill of skills) registry.register(skill);
  return registry;
}

// Preserve the existing independently testable factory export; it carries no loader/bootstrap authority.
export { modelProviders } from "../project/model-providers.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Hoisted: a JSON entry's parse error is reported by the parser's kind of error and position only, never the file's text.
import { jsonParseReason } from "../project/parse-error.js";
import { readProjectJson } from "../project/project-text.js";

function workflowDeclaredInputSchema(body: StudioEntryBody): JsonObject | undefined {
  const workflow = body.workflow;
  if (workflow === undefined) return undefined;
  const fromMeta = workflow.metadata !== undefined && Object.hasOwn(workflow.metadata, "inputSchema")
    ? workflow.metadata.inputSchema
    : undefined;
  if (fromMeta !== null && typeof fromMeta === "object" && !Array.isArray(fromMeta)) {
    return fromMeta as JsonObject;
  }
  const inputNode = workflow.nodes.find((node) => node.kind === "input");
  const fromNode = inputNode?.config !== undefined && Object.hasOwn(inputNode.config, "inputSchema")
    ? inputNode.config.inputSchema
    : undefined;
  if (fromNode !== null && typeof fromNode === "object" && !Array.isArray(fromNode)) {
    return fromNode as JsonObject;
  }
  return undefined;
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { unsupportedSourceOf } from "../project/unsupported-source.js";
