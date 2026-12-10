// What an `omega init` project's JSON entries run with: one concern. Without an omega.studio.json, Studio serves the
// omega.workflow.json and omega.agent.json `omega init` writes. Their specs name tools and skills that live in the
// project's own tools.ts and skills.ts (quickstart.ts registers the same arrays), so a JSON entry alone cannot run:
// every agent step was blocked by its contract ("No tool is registered for ..."). This module gives the JSON entries
// one companion module: an `app` (createOmega) with the project's tools and skills, providers for the `vendor:model`
// specs the entries name (keys from the environment the manifest env and the shell set; `echo` is built in), built
// from Studio's runtime hooks so a tool that needs a person asks the one using Studio. A spec whose vendor has no
// credential in that environment gets a provider that refuses the agent's call in words that name the variable
// (keys/one-key.ts, studioModelProvider), so the project still loads. A project without tools.ts and
// skills.ts gets the app with what the specs need from the runtime alone. A tools or skills module that fails to load
// is the JSON entries' load error, named as any module's is.

import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createOmega, SkillRegistry, type SkillManifest, type ToolDefinition } from "@omega/core";
import type { StudioEntryLoadError } from "@omega/studio-protocol";
import { modelProviders } from "./model-providers.js";
import type { StudioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { importLoadError } from "./module-errors.js";

/** The module names `omega init` writes its tools and skills to, in the order they are looked for. */
const COMPANION_EXTENSIONS = [".ts", ".mts", ".js", ".mjs"] as const;

export type ImportModule = (url: string) => Promise<Readonly<Record<string, unknown>>>;

/** The companion module (`{ app }`), or what failed to load: every JSON entry of the project then carries that error. */
export type InitCompanion =
  | { readonly ok: true; readonly module: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: (entryId: string) => StudioEntryLoadError };

/**
 * Loads the project's tools and skills modules (when they exist) and returns the module the JSON entries load with.
 * `specs` are the parsed JSON entries: the model specs they name get providers.
 */
export async function loadInitCompanion(root: string, specs: readonly unknown[], importModule: ImportModule): Promise<InitCompanion> {
  const tools: ToolDefinition[] = [];
  const skills: SkillManifest[] = [];
  for (const [base, collect] of [["tools", (value: unknown) => collectTools(value, tools)], ["skills", (value: unknown) => collectSkills(value, skills)]] as const) {
    const file = companionFile(root, base);
    if (file === undefined) continue;
    let module: Readonly<Record<string, unknown>>;
    try { module = await importModule(pathToFileURL(file).href); }
    catch (error) {
      return { ok: false, error: (entryId) => importLoadError(error, { id: entryId, module: `./${path.basename(file)}`, root }) };
    }
    for (const value of Object.values(module)) collect(value);
  }
  const providers = modelProviders(specs);
  const app = (studio: StudioRuntimeHooks) => createOmega({
    providers, ...(tools.length === 0 ? {} : { tools }), ...(skills.length === 0 ? {} : { skills: skillRegistryOf(skills) }), ...studio
  });
  return { ok: true, module: { app } };
}

function companionFile(root: string, base: string): string | undefined {
  return COMPANION_EXTENSIONS.map((extension) => path.join(root, `${base}${extension}`)).find((file) => existsSync(file));
}

/** Every tool an export holds: one tool, or an array of them (`scaffoldTools`). First of a name wins. */
function collectTools(value: unknown, into: ToolDefinition[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.execute !== "function") continue;
    if (!into.some((tool) => tool.name === item.name)) into.push(item as unknown as ToolDefinition);
  }
}

/** Every skill manifest an export holds: one, or an array of them (`scaffoldSkills`). First of a name wins. */
function collectSkills(value: unknown, into: SkillManifest[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.instructions !== "string") continue;
    if (!into.some((skill) => skill.name === item.name)) into.push(item as unknown as SkillManifest);
  }
}

function skillRegistryOf(skills: readonly SkillManifest[]): SkillRegistry {
  const registry = new SkillRegistry();
  for (const skill of skills) registry.register(skill);
  return registry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
