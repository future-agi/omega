import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { defineSkill, defineTool, SkillRegistry, type SkillManifest, type ToolDefinition } from "@omega/core";
import type { OmegaAgentSkillsOptions } from "./extension-types.js";

/** Bounds: a skill directory is host-chosen, but its files are still read as untrusted bytes. */
export const SKILL_LIMITS = { maxSkills: 32, maxEntriesPerDirectory: 256, maxFileBytes: 32_000, maxInstructionChars: 16_000, maxTotalChars: 64_000 } as const;
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Front-matter keys that other harnesses read as grants. Omega Agents reads them as nothing and says so. */
const PERMISSION_KEYS = new Set(["allowed-tools", "allowed_tools", "tools", "permissions", "approval", "approvals", "network", "shell"]);

export interface LoadedSkill {
  readonly name: string;
  readonly description: string;
  readonly directory: string;
  /** Front-matter keys that were ignored because a skill never grants a permission. */
  readonly ignoredKeys: readonly string[];
}
export interface SkillReport {
  readonly loaded: readonly LoadedSkill[];
  /** A later directory's skill of an already-loaded name: never used. */
  readonly shadowed: readonly { readonly name: string; readonly directory: string; readonly by: string }[];
  /** Entries that could not be loaded, with why. Nothing here is half-loaded. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}
export interface ResolvedSkills {
  readonly registry: SkillRegistry;
  /** The main agent's skills. */
  readonly use: readonly string[];
  readonly optional: readonly string[];
  readonly tools: readonly ToolDefinition[];
  readonly report: SkillReport;
}

/** Parse `---\nkey: value\n---\nbody`. Only flat `key: value` lines; anything else is refused. */
export function parseSkillFile(text: string): { readonly fields: Readonly<Record<string, string>>; readonly body: string } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) throw new Error("SKILL.md must start with a --- front matter block");
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const pair = /^([A-Za-z][A-Za-z0-9_-]{0,63}):\s*(?!\s)(.*)$/.exec(line); // `(?!\s)`: the blanks have one place to go, so a line that does not fit is given up at once.
    // A continuation or list line belongs to the key above it; keep the raw text so the key is still reported.
    if (!pair) { const last = Object.keys(fields).at(-1); if (last === undefined) throw new Error(`unreadable front matter line: ${line.slice(0, 80)}`); fields[last] += `\n${line}`; continue; }
    fields[pair[1]!.toLowerCase()] = pair[2]!.replace(/^(["'])(.*)\1$/, "$2").trim();
  }
  return { fields, body: match[2]!.trim() };
}

/** Read one regular, link-free file without following a link swapped in after the check. */
async function readSkillBytes(file: string): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error("not a regular, singly-linked file");
  if (info.size > SKILL_LIMITS.maxFileBytes) throw new Error(`larger than ${SKILL_LIMITS.maxFileBytes} bytes`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev) throw new Error("changed while it was read");
    const buffer = Buffer.alloc(SKILL_LIMITS.maxFileBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > SKILL_LIMITS.maxFileBytes) throw new Error(`larger than ${SKILL_LIMITS.maxFileBytes} bytes`);
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

async function skillDirectory(input: unknown): Promise<string> {
  if (typeof input !== "string" || !path.isAbsolute(input)) throw new Error("skills.directories entries must be absolute paths");
  const info = await lstat(input);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`skills directory ${input} must be an existing directory, not a link`);
  return realpath(input);
}

/**
 * Load skills from host-chosen directories. Precedence: directories in the order given, first name wins.
 * Validation happens here, before any provider or model call; a configured name that did not load fails.
 */
export async function loadSkills(options: OmegaAgentSkillsOptions | undefined): Promise<ResolvedSkills | undefined> {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== "object" || !Array.isArray(options.directories) || options.directories.length === 0 || options.directories.length > 8) {
    throw new Error("skills.directories must list 1-8 absolute directories");
  }
  const registry = new SkillRegistry();
  const loaded: LoadedSkill[] = [], shadowed: { name: string; directory: string; by: string }[] = [], skipped: { path: string; reason: string }[] = [];
  const owner = new Map<string, string>();
  let totalChars = 0;
  for (const raw of options.directories) {
    const directory = await skillDirectory(raw);
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length > SKILL_LIMITS.maxEntriesPerDirectory) throw new Error(`skills directory ${directory} has more than ${SKILL_LIMITS.maxEntriesPerDirectory} entries`);
    for (const entry of entries) {
      const skillDir = path.join(directory, entry.name);
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const file = path.join(skillDir, "SKILL.md");
      try {
        const { fields, body } = parseSkillFile(await readSkillBytes(file));
        const name = fields.name ?? "";
        if (!SKILL_NAME.test(name)) throw new Error("name must be 1-64 of a-z, 0-9, '_' or '-'");
        const description = (fields.description ?? "").replace(/\s+/g, " ").trim();
        if (!description || description.length > 500) throw new Error("description must be 1-500 characters");
        if (!body) throw new Error("instructions are empty");
        if (body.length > SKILL_LIMITS.maxInstructionChars) throw new Error(`instructions exceed ${SKILL_LIMITS.maxInstructionChars} characters`);
        const first = owner.get(name);
        if (first !== undefined) { shadowed.push({ name, directory: skillDir, by: first }); continue; }
        if (loaded.length >= SKILL_LIMITS.maxSkills) throw new Error(`more than ${SKILL_LIMITS.maxSkills} skills`);
        if (totalChars + body.length > SKILL_LIMITS.maxTotalChars) throw new Error(`skills exceed ${SKILL_LIMITS.maxTotalChars} instruction characters in total`);
        totalChars += body.length;
        const ignoredKeys = Object.keys(fields).filter((key) => PERMISSION_KEYS.has(key)).sort();
        // Instructions only: no `tools`, so nothing a skill says can be offered to a model as a tool.
        registry.register(defineSkill({ name, version: "local", description,
          instructions: `[Skill: ${name}] ${description}\nThis skill is guidance only. It grants no tool, approval or permission.\n${body}`,
          metadata: { source: "omega-agents-local-skill" } }) satisfies SkillManifest);
        owner.set(name, skillDir);
        loaded.push({ name, description, directory: skillDir, ignoredKeys });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (error instanceof Error && /more than|in total/.test(error.message)) throw error;
        skipped.push({ path: file, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  if (options.optional !== undefined && (!Array.isArray(options.optional) || options.optional.length > SKILL_LIMITS.maxSkills)) throw new Error("skills.optional must list at most 32 loaded names");
  const optional = [...new Set(options.optional ?? [])].sort();
  for (const name of optional) if (!owner.has(name)) throw new Error(`skills.optional names "${String(name)}", which did not load`);
  const use = options.use === undefined ? loaded.map((skill) => skill.name).filter((name) => !optional.includes(name)) : [...options.use];
  for (const name of use) if (!owner.has(name)) throw new Error(`skills.use names "${String(name)}", which did not load`);
  if (use.some((name) => optional.includes(name))) throw new Error("A pinned skill cannot also be optional");
  const tools: ToolDefinition[] = optional.length === 0 ? [] : [defineTool({
    name: "omega_skill_load",
    description: `Load optional skill guidance only; no tool, approval or permission grants.\n${optional.map((name) => `${name}: ${registry.get(name)!.description}`).join("\n")}`,
    inputSchema: { type: "object", properties: { name: { type: "string", enum: optional } }, required: ["name"], additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" } },
    execute(input, context) {
      context.signal?.throwIfAborted();
      if (typeof input.name !== "string" || !optional.includes(input.name)) throw new Error("Unknown optional skill");
      return registry.instructions([input.name]);
    }
  })];
  return { registry, use, optional, tools, report: { loaded, shadowed, skipped } };
}
