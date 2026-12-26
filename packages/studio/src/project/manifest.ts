// Finding a project: `omega.studio.json` in the project directory (or the file named), else the
// `omega.workflow.json` and `omega.agent.json` an `omega init` project has, else a root `langgraph.json` whose graphs can
// run, else Python or Node bridge discovery when eligible.
// Other folders remain empty projects: `omega dev` works in any folder (STUDIO-10X §6.1, §6.2 "Empty project").
// `--workflow <module>` is a one-entry project. Nothing here imports user code; entry-loader.ts does.

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
  parseStudioProjectManifest, STUDIO_PROJECT_MANIFEST_FILE, StudioProtocolError,
  type JsonObject, type StudioSkippedConfig, type StudioManifestBridge, type StudioManifestEntryDeclaration, type StudioManifestEnv
} from "@omega/studio-protocol";
import type { StudioPresetDeclarations } from "./types.js";
import type { BridgeSource } from "@omega/studio-adapter-bridge";
import { noRunnableGraph, skippedConfig } from "./langgraph-refusal.js";
import { discoverNodeBridge, discoverPythonBridge, importedLangGraphBridge, type LangGraphHttpApp, type LangGraphSelection, type RefusedGraph } from "./foreign-sources.js";

export const STUDIO_FALLBACK_FILES = [
  { file: "omega.workflow.json", id: "workflow", kind: "workflow" },
  { file: "omega.agent.json", id: "agent", kind: "agent" }
] as const;

/** A LangGraph project's own config: read at the project root when there is no omega.studio.json. */
const LANGGRAPH_CONFIG_FILE = "langgraph.json";

export type StudioEntryDeclarationSource =
  | {
    readonly type: "module"; readonly id: string; readonly kind: string; readonly modulePath: string; readonly module: string;
    readonly export: string; readonly label?: string; readonly inputSchema?: JsonObject; readonly env?: StudioManifestEnv;
    readonly presetDeclarations?: StudioPresetDeclarations;
  }
  | { readonly type: "json"; readonly id: string; readonly kind: string; readonly filePath: string; readonly module: string }
  | { readonly type: "invalid"; readonly id: string; readonly module: string; readonly message: string };

export interface StudioProjectSource {
  readonly root: string;
  readonly name: string;
  readonly source: "manifest" | "fallback" | "workflow";
  readonly env?: StudioManifestEnv;
  /** Validated LangGraph env values from an inline map or dotenv file, staged for its bridge children. */
  readonly langgraphEnv?: Readonly<Record<string, string>>;
  readonly declarations: readonly StudioEntryDeclarationSource[];
  /** omega.studio.json's `bridge`: a process Studio starts, whose described entries it lists after the declared ones. */
  readonly bridges?: readonly BridgeSource[];
  /** A root langgraph.json that was found and skipped (no manifest names it, and Studio cannot run it), with why and how to fix it. */
  readonly skippedConfigs?: readonly StudioSkippedConfig[];
  readonly langgraphSelection?: LangGraphSelection;
  /** Every graph of a JavaScript langgraph.json with several, in the order written (`langgraphSelection` is the first); absent for one graph. */
  readonly langgraphSelections?: readonly LangGraphSelection[];
  /** An imported Python langgraph.json's `checkpointer.ttl`, mapped onto omega serve's thread sweep. */
  readonly langgraphThreadTtl?: { readonly ttlMinutes: number; readonly sweepMinutes: number };
  /** A runnable Python langgraph.json's `http.app`; the agent server serves it, nothing here imports it. */
  readonly langgraphHttpApp?: LangGraphHttpApp;
}

/** What to add to a folder with no agents (said by `omega dev` and shown on Home). */
export const NO_ENTRIES_MESSAGE = [
  `No entries found. Add an ${STUDIO_PROJECT_MANIFEST_FILE} that lists your workflows and agents:`,
  "",
  "  {",
  '    "entries": [',
  '      { "id": "router", "kind": "workflow", "module": "./src/router.ts", "export": "workflow" }',
  "    ]",
  "  }",
  "",
  "or name one module with --workflow <module>."
].join("\n");

/** Reads the project at `location`: a directory, or a manifest file. */
export function discoverStudioProject(
  location: string, options: { readonly acceptedLangGraphSettings?: readonly string[] } = {}
): StudioProjectSource {
  const resolved = path.resolve(location);
  if (!existsSync(resolved)) throw new Error(`Project ${resolved} does not exist.`);
  const isFile = statSync(resolved).isFile();
  const root = isFile ? path.dirname(resolved) : resolved;
  const manifestPath = isFile ? resolved : path.join(root, STUDIO_PROJECT_MANIFEST_FILE);
  if (existsSync(manifestPath)) return manifestSource(root, manifestPath);
  const declarations = STUDIO_FALLBACK_FILES
    .filter((item) => existsSync(path.join(root, item.file)))
    .map((item): StudioEntryDeclarationSource => ({
      type: "json", id: item.id, kind: item.kind, filePath: path.join(root, item.file), module: item.file
    }));
  // A root langgraph.json opens without a manifest. Unreadable env inputs report an error; a skipped config
  // records a reason and a fix for the caller.
  const skippedConfigs: StudioSkippedConfig[] = [];
  const refusedGraphs: RefusedGraph[] = [];
  const imported = declarations.length === 0 && existsSync(path.join(root, LANGGRAPH_CONFIG_FILE))
    ? importedLangGraphBridge(root, [{ format: "langgraph", path: `./${LANGGRAPH_CONFIG_FILE}` }], "skip", (skipped, graph) => { skippedConfigs.push(skipped); if (graph !== undefined) refusedGraphs.push(graph); }, options.acceptedLangGraphSettings) : undefined;
  // A graph of a JavaScript langgraph.json that cannot run is listed as an entry that says why, beside the ones that do.
  const listed = (graphs: readonly RefusedGraph[]): StudioEntryDeclarationSource[] => graphs.map(({ id, skipped }) =>
    ({ type: "invalid", id, module: `./${LANGGRAPH_CONFIG_FILE}`, message: `${skipped.reason} Fix: ${skipped.fix}` }));
  // The file is right and a graph of it is being written: the project keeps its list also when no graph compiles just now.
  if (refusedGraphs.some(({ typo }) => typo)) return { root, name: path.basename(root), source: "fallback", declarations: listed(refusedGraphs) };
  if (imported !== undefined) {
    const refused = listed(imported.refused ?? []);
    return {
      root: imported.bridge.cwd, name: path.basename(root), source: "fallback", declarations: [...declarations, ...refused], bridges: imported.bridges ?? [imported.bridge],
      ...(imported.selection === undefined ? {} : { langgraphSelection: imported.selection }),
      ...(imported.selections === undefined ? {} : { langgraphSelections: imported.selections }),
      ...(imported.inlineEnv === undefined ? {} : { langgraphEnv: imported.inlineEnv }),
      ...(imported.threadTtl === undefined ? {} : { langgraphThreadTtl: imported.threadTtl }),
      ...(imported.httpApp === undefined ? {} : { langgraphHttpApp: imported.httpApp })
    };
  }
  // A langgraph.json that opened nothing and recorded no reason (a Python config the bridge refuses) still says so.
  if (imported === undefined && declarations.length === 0 && skippedConfigs.length === 0 && existsSync(path.join(root, LANGGRAPH_CONFIG_FILE))) {
    skippedConfigs.push(skippedConfig(noRunnableGraph()));
  }
  // A candidate is not an entry until its child describes it; mixed projects retain Python precedence.
  const bridge = declarations.length === 0 ? discoverPythonBridge(root) ?? discoverNodeBridge(root) : undefined;
  return {
    root: bridge?.cwd ?? root, name: path.basename(root), source: "fallback", declarations, ...(bridge === undefined ? {} : { bridges: [bridge] }),
    ...(skippedConfigs.length === 0 ? {} : { skippedConfigs })
  };
}

/** `--workflow <module>`: one entry, its id taken from the workflow once it loads. */
export function workflowModuleSource(modulePath: string, cwd = process.cwd()): StudioProjectSource {
  const resolved = path.resolve(cwd, modulePath);
  return {
    root: cwd,
    name: path.basename(resolved).replace(/\.[^.]+$/, ""),
    source: "workflow",
    declarations: [{ type: "module", id: "workflow", kind: "workflow", modulePath: resolved, module: relativeTo(cwd, resolved), export: "workflow" }]
  };
}

function manifestSource(root: string, manifestPath: string): StudioProjectSource {
  let raw: unknown;
  try { raw = readProjectJson(manifestPath); }
  catch (error) { throw new Error(`${relativeTo(root, manifestPath)} is not valid JSON: ${jsonReason(error)}`); }
  let manifest;
  try { manifest = parseStudioProjectManifest(raw); }
  catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    throw new Error(`${relativeTo(root, manifestPath)}: ${error.message} (at ${String(error.details?.path ?? "$")})`);
  }
  const base = path.dirname(manifestPath);
  const declarations = manifest.entries.map((item): StudioEntryDeclarationSource => {
    if (!item.ok) return { type: "invalid", id: item.id, module: STUDIO_PROJECT_MANIFEST_FILE, message: `${item.path}: ${item.message}` };
    const modulePath = path.resolve(base, item.entry.module);
    return {
      type: "module", id: item.entry.id, kind: item.entry.kind, modulePath, module: relativeTo(root, modulePath), export: item.entry.export,
      ...(item.entry.label === undefined ? {} : { label: item.entry.label }),
      ...(item.entry.inputSchema === undefined ? {} : { inputSchema: item.entry.inputSchema }),
      ...(item.entry.env === undefined ? {} : { env: item.entry.env }),
      ...presetDeclarationsOf(item.entry)
    };
  });
  const imported = declarations.length === 0 && manifest.bridge === undefined ? importedLangGraphBridge(root, manifest.foreignSources) : undefined;
  return {
    root: imported?.bridge.cwd ?? root, name: manifest.name ?? path.basename(root), source: "manifest", declarations,
    ...(manifest.env === undefined ? {} : { env: manifest.env }),
    ...(imported === undefined ? {} : { bridges: imported.bridges ?? [imported.bridge] }),
    ...(imported?.selection === undefined ? {} : { langgraphSelection: imported.selection }),
    ...(imported?.selections === undefined ? {} : { langgraphSelections: imported.selections }),
    ...(imported?.inlineEnv === undefined ? {} : { langgraphEnv: imported.inlineEnv }),
    ...(imported?.threadTtl === undefined ? {} : { langgraphThreadTtl: imported.threadTtl }),
    ...(imported?.httpApp === undefined ? {} : { langgraphHttpApp: imported.httpApp }),
    ...(manifest.bridge === undefined ? {} : { bridges: [bridgeSourceOf(root, base, manifest.bridge)] })
  };
}

/**
 * JSON.parse's reason without the excerpt of the file it may quote (`Unexpected token 'x', ..."KEY": x..." is
 * not valid JSON`): the manifest holds env values, and a reason reaches `info` and the dev stream after a reload.
 */
export function jsonReason(error: unknown): string {
  // Only the parser's kind of error and its line and column (parse-error.ts): not even the one character V8 names.
  return jsonParseReason(error);
}

export function relativeTo(root: string, file: string): string {
  const relative = path.relative(root, file).split(path.sep).join("/");
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : `./${relative}`;
}

/** The id a bridge's own load error is listed under when its process never describes its entries. */
const STUDIO_BRIDGE_SOURCE_ID = "bridge";

/** omega.studio.json's `bridge`, resolved against the manifest's directory. Nothing starts here; the worker's loader does. */
function bridgeSourceOf(root: string, base: string, bridge: StudioManifestBridge): BridgeSource {
  return {
    id: STUDIO_BRIDGE_SOURCE_ID, module: `${relativeTo(root, path.join(base, STUDIO_PROJECT_MANIFEST_FILE))}#bridge`,
    argv: [...bridge.command], cwd: path.resolve(base, bridge.cwd ?? "."), env: [...(bridge.env ?? [])]
  };
}

/** The run preset declarations of a manifest entry (contextSchema, configurable), when it has any. */
function presetDeclarationsOf(entry: StudioManifestEntryDeclaration): { readonly presetDeclarations?: StudioPresetDeclarations } {
  if (entry.contextSchema === undefined && entry.configurable === undefined) return {};
  return {
    presetDeclarations: {
      ...(entry.contextSchema === undefined ? {} : { contextSchema: entry.contextSchema }),
      ...(entry.configurable === undefined ? {} : { configurable: entry.configurable })
    }
  };
}

// Hoisted: jsonReason above reads it only when called.
import { jsonParseReason } from "./parse-error.js";
import { readProjectJson } from "./project-text.js";
