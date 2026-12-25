import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { lastN } from "./collection-utils.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import type { AgentSpec, JsonObject, JsonValue, MessageRole, ModelName } from "./types.js";

export type PromptTemplateRole = Extract<MessageRole, "system" | "developer" | "user" | "assistant"> | "template";
export type PromptVariableType = "string" | "number" | "boolean" | "json";

/** A template variable, written `{{name}}` in the template. */
export interface PromptVariable {
  /** Variable name as written between `{{` and `}}`. */
  readonly name: string;
  /**
   * How a value is coerced when rendering: `string`, `number`, `boolean`, or `json` (a string is parsed
   * as JSON).
   *
   * @default "string"
   */
  readonly type?: PromptVariableType;
  /**
   * Rendering throws when a required variable has no value. When unset, a variable is required unless
   * it has a `defaultValue`.
   */
  readonly required?: boolean;
  /** What the variable holds. Stored with the version. */
  readonly description?: string;
  /** Value used when rendering gets none. It must coerce to `type`. */
  readonly defaultValue?: JsonValue;
}

export type PromptVersionVariable = Required<Pick<PromptVariable, "name" | "type" | "required">> &
  Omit<PromptVariable, "name" | "type" | "required">;

/** One prompt version to store with `createVersion`. */
export interface PromptVersionCreateInput {
  /**
   * Id shared by every version of the prompt. When absent, the version joins the prompt that already holds a version with this `name`;
   * when none does, the id is `prompt_` plus the lowercased name with other characters turned into `-`.
   */
  readonly promptId?: string;
  /** Prompt name. Required; whitespace only is refused. */
  readonly name: string;
  /**
   * The prompt text, with `{{variable}}` placeholders. Required. A placeholder with no declared
   * variable becomes a required `string` variable.
   */
  readonly template: string;
  /**
   * Message role the template is for.
   *
   * @default "system"
   */
  readonly role?: PromptTemplateRole;
  /** Model id the prompt was written for. `applyPromptVersionToAgentSpec` sets it on the agent. */
  readonly model?: ModelName;
  /** Declared variables. Duplicates are refused. */
  readonly variables?: readonly PromptVariable[];
  /**
   * Human label, for example a release name. `applyPromptVersionToAgentSpec` sets it as the agent's
   * `version`.
   */
  readonly label?: string;
  /** Who wrote the version. Recorded. */
  readonly authorId?: string;
  /** Version this one follows. When absent, the prompt's latest version. */
  readonly previousVersionId?: string;
  /** Tags for filtering with `listVersions`. Duplicates are removed. */
  readonly tags?: readonly string[];
  /** Free-form JSON stored with the version and included in its fingerprint. */
  readonly metadata?: JsonObject;
}

export interface PromptVersion {
  readonly id: string;
  readonly promptId: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly name: string;
  readonly role: PromptTemplateRole;
  readonly template: string;
  readonly model?: ModelName;
  readonly variables: readonly PromptVersionVariable[];
  readonly label?: string;
  readonly authorId?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

/** The values to render a prompt version with. `renderPromptVersion` also accepts the values map on its own. */
export interface PromptRenderInput {
  /**
   * The value for each template variable, by name. Each value is converted to the variable's type; a
   * missing, `undefined` or `null` value takes the variable's default, and a missing required variable
   * throws.
   */
  readonly values?: Record<string, JsonValue | undefined>;
}

export interface PromptRenderResult {
  readonly id: string;
  readonly promptId: string;
  readonly versionId: string;
  readonly fingerprint: string;
  readonly rendered: string;
  readonly values: JsonObject;
  readonly missingVariables: readonly string[];
  readonly usedVariables: readonly string[];
  readonly defaultedVariables: readonly string[];
}

export type PromptVersionDiffStatus = "added" | "removed" | "changed" | "unchanged";

export interface PromptVersionDiffItem {
  readonly path: string;
  readonly status: PromptVersionDiffStatus;
  readonly before?: JsonValue;
  readonly after?: JsonValue;
}

export interface PromptVersionDiff {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly fromFingerprint: string;
  readonly toFingerprint: string;
  readonly changed: boolean;
  readonly generatedAt: string;
  readonly changes: readonly PromptVersionDiffItem[];
}

/** Which versions `listVersions` returns. A string is shorthand for `{ promptId }`. */
export interface PromptVersionFilter {
  /** Only versions of this prompt. */
  readonly promptId?: string;
  /** Only versions carrying this tag. */
  readonly tag?: string;
  /** Only versions carrying every one of these tags. */
  readonly tags?: readonly string[];
  /** Keep only the last this many versions of the sorted list (by prompt id, then version number); 0 or less keeps none. */
  readonly limit?: number;
}

/**
 * Stores numbered, fingerprinted versions of prompts. `InMemoryPromptRegistry` and `FilePromptRegistry`
 * implement it.
 */
export interface PromptRegistry {
  /** Stores a new version, numbered one after the prompt's latest. */
  createVersion(input: PromptVersionCreateInput): Promise<PromptVersion>;
  /** The version with this id, or `undefined`. */
  getVersion(id: string): Promise<PromptVersion | undefined>;
  /** The prompt's highest-numbered version, or `undefined`. */
  latestVersion(promptId: string): Promise<PromptVersion | undefined>;
  /** Versions matching the filter, sorted by prompt id, then version number. */
  listVersions(filter?: PromptVersionFilter | string): Promise<PromptVersion[]>;
}

/** Options for `createPromptVersion` that fix values it would otherwise compute. */
export interface PromptVersionCreateOptions {
  /** The version's creation time as an ISO 8601 timestamp. When absent, the current time. */
  readonly createdAt?: string;
  /**
   * The version number. When absent, one more than the previous version's number, or 1 when there
   * is no previous version. It is part of the version's id.
   */
  readonly version?: number;
}

type NormalizedPromptVariable = PromptVersionVariable;

type NormalizedPromptVersionInput = Required<Pick<PromptVersionCreateInput, "promptId" | "name" | "template" | "role" | "variables" | "tags">> &
  Omit<PromptVersionCreateInput, "promptId" | "name" | "template" | "role" | "variables" | "tags"> & {
    readonly variables: readonly NormalizedPromptVariable[];
  };

const PROMPT_ROLES = ["system", "developer", "user", "assistant", "template"] as const;
const PROMPT_VARIABLE_TYPES = ["string", "number", "boolean", "json"] as const;
const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z_][\w.-]*)\s*\}\}/g;

/** A prompt registry held in memory. Its versions are lost when the process exits. */
export class InMemoryPromptRegistry implements PromptRegistry {
  private readonly versions = new Map<string, PromptVersion>();

  /** Stores a new version, numbered one after the prompt's latest. */
  async createVersion(input: PromptVersionCreateInput): Promise<PromptVersion> {
    const all = Array.from(this.versions.values());
    const promptId = joinPromptByName(all, input);
    const previous = latestPromptVersion(all, promptId);
    const version = createPromptVersion({ ...input, promptId }, previous);
    this.versions.set(version.id, version);
    return version;
  }

  /** The version with this id, or `undefined`. */
  async getVersion(id: string): Promise<PromptVersion | undefined> {
    return this.versions.get(id);
  }

  /** The prompt's highest-numbered version, or `undefined`. */
  async latestVersion(promptId: string): Promise<PromptVersion | undefined> {
    return latestPromptVersion(Array.from(this.versions.values()), normalizePromptId(promptId, promptId));
  }

  /** Versions matching the filter, sorted by prompt id, then version number. */
  async listVersions(filter?: PromptVersionFilter | string): Promise<PromptVersion[]> {
    return filterPromptVersions(Array.from(this.versions.values()), filter);
  }
}

/**
 * A prompt registry kept in one JSON file.
 *
 * Several registries, in this process or in others, can share the file. `createVersion` takes a
 * cross-process lock (`<file>.lock`) and re-reads the file inside it before numbering and writing the
 * new version, so no writer erases a version it never saw and two writers never both claim the same
 * version number. `getVersion`, `latestVersion` and `listVersions` re-read the file on every call.
 */
export class FilePromptRegistry implements PromptRegistry {
  /** `filePath` is the JSON file that holds every version. It is created on the first write. */
  constructor(private readonly filePath: string) {}

  /**
   * Stores a new version under a cross-process file lock, re-reading the file first so no concurrent
   * writer's version is lost or renumbered.
   */
  async createVersion(input: PromptVersionCreateInput): Promise<PromptVersion> {
    return withFileStoreLock(this.filePath, "prompt registry", async () => {
      const versions = await this.load();
      const promptId = joinPromptByName(Array.from(versions.values()), input);
      const previous = latestPromptVersion(Array.from(versions.values()), promptId);
      const version = createPromptVersion({ ...input, promptId }, previous);
      versions.set(version.id, version);
      await this.flush(versions);
      return version;
    });
  }

  /** The version with this id, read afresh from the file, or `undefined`. */
  async getVersion(id: string): Promise<PromptVersion | undefined> {
    return (await this.load()).get(id);
  }

  /** The prompt's highest-numbered version, read afresh from the file. */
  async latestVersion(promptId: string): Promise<PromptVersion | undefined> {
    return latestPromptVersion(Array.from((await this.load()).values()), normalizePromptId(promptId, promptId));
  }

  /** Versions matching the filter, read afresh from the file. */
  async listVersions(filter?: PromptVersionFilter | string): Promise<PromptVersion[]> {
    return filterPromptVersions(Array.from((await this.load()).values()), filter);
  }

  /**
   * Read the file afresh on every call, so versions written by other registries are seen. Each call
   * gets its own map: no instance state that a concurrent read could replace under a write.
   */
  private async load(): Promise<Map<string, PromptVersion>> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const stored = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.versions)
          ? raw.versions
          : [];
      return new Map(stored.filter(isPromptVersion).map((version) => [version.id, version]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return new Map();
    }
  }

  private async flush(versions: ReadonlyMap<string, PromptVersion>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload = {
      version: 1,
      versions: sortedPromptVersions(Array.from(versions.values())).map(promptVersionToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Builds a version record from input without storing it: numbered one after `previous` (or 1),
 * fingerprinted from its content, with undeclared placeholders added as required string variables.
 * Throws on an empty name or template, an unknown role or variable type, or a duplicate variable.
 */
export function createPromptVersion(input: PromptVersionCreateInput, previous?: PromptVersion, options: PromptVersionCreateOptions = {}): PromptVersion {
  const normalized = normalizePromptVersionInput(input);
  const versionNumber = options.version ?? (previous === undefined ? 1 : previous.version + 1);
  const createdAt = options.createdAt ?? nowIso();
  const fingerprint = promptFingerprint(normalized);
  const id = `promptv_${stableFingerprint(cleanObject({
    promptId: normalized.promptId,
    version: versionNumber,
    fingerprint
  })).slice(0, 16)}`;

  return cleanObject({
    id,
    promptId: normalized.promptId,
    version: versionNumber,
    fingerprint,
    name: normalized.name,
    role: normalized.role,
    template: normalized.template,
    model: normalized.model,
    variables: normalized.variables.map(promptVariableToJson),
    label: normalized.label,
    authorId: normalized.authorId,
    tags: [...normalized.tags],
    createdAt,
    previousVersionId: normalized.previousVersionId ?? previous?.id,
    metadata: normalized.metadata
  }) as unknown as PromptVersion;
}

/**
 * Builds the input for a version of an agent's instructions: prompt id `agent:<id>:instructions`, role
 * `system`, the agent's model and version, and a summary of its tools, memory and sandbox in the
 * metadata.
 */
export function createPromptVersionFromAgentSpec(agent: AgentSpec, options: {
  /** The prompt id the version belongs to. Default: `agent:<agent id>:instructions`. */
  readonly promptId?: string;
  /** The version's label. Default: the agent's `version`, when it has one. */
  readonly label?: string;
  /** Who made the version, recorded on it. */
  readonly authorId?: string;
  /** Extra tags. `agent-instructions` is always added; duplicates are dropped. */
  readonly tags?: readonly string[];
  /** Extra metadata, merged under the agent summary (agent id and version, tools, memory, sandbox), which wins on a clash. */
  readonly metadata?: JsonObject;
} = {}): PromptVersionCreateInput {
  return cleanObject({
    promptId: options.promptId ?? `agent:${agent.id}:instructions`,
    name: `${agent.name} instructions`,
    role: "system",
    template: agent.instructions,
    model: agent.model,
    label: options.label ?? agent.version,
    authorId: options.authorId,
    tags: uniqueStrings(["agent-instructions", ...(options.tags ?? [])]),
    metadata: cleanObject({
      ...(options.metadata ?? {}),
      agentId: agent.id,
      agentVersion: agent.version,
      modalities: [...(agent.modalities ?? [])],
      tools: [...(agent.tools ?? [])],
      skills: [...(agent.skills ?? [])],
      handoffs: [...(agent.handoffs ?? [])],
      memoryEnabled: agent.memory?.enabled ?? false,
      memoryScopes: [...(agent.memory?.scopes ?? [])],
      learningMode: agent.learning?.mode ?? null,
      sandboxMode: agent.sandbox?.mode ?? null
    })
  }) as unknown as PromptVersionCreateInput;
}

/**
 * Returns a copy of the agent with the version's template as its instructions, the version's model
 * (when set) and label (as `version`), and the prompt version id and fingerprint in its metadata.
 */
export function applyPromptVersionToAgentSpec(agent: AgentSpec, version: PromptVersion): AgentSpec {
  const next: AgentSpec = {
    ...agent,
    instructions: version.template,
    model: version.model ?? agent.model,
    metadata: cleanObject({
      ...(agent.metadata ?? {}),
      promptVersionId: version.id,
      promptId: version.promptId,
      promptFingerprint: version.fingerprint
    })
  };
  if (version.label !== undefined) {
    return { ...next, version: version.label };
  }
  return next;
}

/**
 * Fills a version's `{{variables}}` from `values`, coercing each to its type and applying defaults.
 * Throws when a required variable has no value. Returns the text and which variables were used and
 * defaulted.
 */
export function renderPromptVersion(version: PromptVersion, input: PromptRenderInput | Record<string, JsonValue | undefined> = {}): PromptRenderResult {
  const rawValues = promptRenderValues(input);
  const variables = promptVariablesForRender(version);
  const valueMap = new Map<string, JsonValue>();
  const defaultedVariables: string[] = [];

  for (const variable of variables) {
    const raw = rawValues[variable.name];
    if (raw !== undefined && raw !== null) {
      valueMap.set(variable.name, coercePromptVariableValue(variable, raw));
      continue;
    }
    if (variable.defaultValue !== undefined) {
      valueMap.set(variable.name, variable.defaultValue);
      defaultedVariables.push(variable.name);
    }
  }

  const missingVariables = variables.filter((variable) => variable.required && !valueMap.has(variable.name)).map((variable) => variable.name);
  if (missingVariables.length > 0) {
    throw new Error(`Missing required prompt variables: ${missingVariables.join(", ")}`);
  }

  const usedVariables = promptVariablesFromTemplate(version.template);
  const rendered = version.template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    const value = valueMap.get(name);
    return value === undefined || value === null ? "" : promptValueToString(value);
  });
  const values = Object.fromEntries([...valueMap.entries()].sort(([left], [right]) => left.localeCompare(right))) as JsonObject;

  return {
    id: `promptr_${stableFingerprint(cleanObject({ versionId: version.id, values })).slice(0, 16)}`,
    promptId: version.promptId,
    versionId: version.id,
    fingerprint: version.fingerprint,
    rendered,
    values,
    missingVariables,
    usedVariables,
    defaultedVariables
  };
}

/** Compares two versions field by field and lists every added, removed and changed value. */
export function diffPromptVersions(from: PromptVersion, to: PromptVersion): PromptVersionDiff {
  const left = promptVersionComparable(from);
  const right = promptVersionComparable(to);
  const changes = diffJson(left, right, "$");
  const changeJson = changes.map(promptVersionDiffItemToJson);
  return {
    id: `promptdiff_${stableFingerprint(cleanObject({ from: from.id, to: to.id, changes: changeJson })).slice(0, 16)}`,
    from: from.id,
    to: to.id,
    fromFingerprint: from.fingerprint,
    toFingerprint: to.fingerprint,
    changed: changes.length > 0,
    generatedAt: nowIso(),
    changes
  };
}

/** A JSON copy of a version, with undefined fields removed. */
export function promptVersionToJson(version: PromptVersion): JsonObject {
  return cleanObject({
    id: version.id,
    promptId: version.promptId,
    version: version.version,
    fingerprint: version.fingerprint,
    name: version.name,
    role: version.role,
    template: version.template,
    model: version.model,
    variables: version.variables.map(promptVariableToJson),
    label: version.label,
    authorId: version.authorId,
    tags: [...version.tags],
    createdAt: version.createdAt,
    previousVersionId: version.previousVersionId,
    metadata: version.metadata
  });
}

/** A JSON copy of a version diff. */
export function promptVersionDiffToJson(diff: PromptVersionDiff): JsonObject {
  return {
    id: diff.id,
    from: diff.from,
    to: diff.to,
    fromFingerprint: diff.fromFingerprint,
    toFingerprint: diff.toFingerprint,
    changed: diff.changed,
    generatedAt: diff.generatedAt,
    changes: diff.changes.map(promptVersionDiffItemToJson)
  };
}

/**
 * A short JSON summary of a version for listings: ids, number, fingerprint, name, role, model, variable
 * names, tags and dates. The template is left out.
 */
export function summarizePromptVersion(version: PromptVersion): JsonObject {
  return cleanObject({
    id: version.id,
    promptId: version.promptId,
    version: version.version,
    fingerprint: version.fingerprint,
    name: version.name,
    role: version.role,
    model: version.model ?? null,
    variables: version.variables.map((variable) => variable.name),
    tags: [...version.tags],
    createdAt: version.createdAt,
    previousVersionId: version.previousVersionId ?? null
  });
}

function normalizePromptVersionInput(input: PromptVersionCreateInput): NormalizedPromptVersionInput {
  const name = input.name.trim();
  const template = input.template;
  if (!name) {
    throw new Error("Prompt name is required.");
  }
  if (!template.trim()) {
    throw new Error("Prompt template is required.");
  }

  return {
    ...input,
    promptId: promptIdFromInput(input),
    name,
    template,
    role: normalizePromptRole(input.role ?? "system"),
    variables: normalizePromptVariables(input.variables ?? [], template),
    tags: uniqueStrings(input.tags ?? [])
  };
}

/**
 * The prompt a new version belongs to: the explicit `promptId`, else the prompt that already holds a
 * version with this `name` (so a version added by name joins it), else an id made from the name.
 */
function joinPromptByName(versions: readonly PromptVersion[], input: Pick<PromptVersionCreateInput, "promptId" | "name">): string {
  if (input.promptId?.trim()) {
    return promptIdFromInput(input);
  }
  const name = input.name.trim();
  const existing = sortedPromptVersions([...versions]).reverse().find((version) => version.name.trim() === name);
  return existing?.promptId ?? promptIdFromInput(input);
}

function promptIdFromInput(input: Pick<PromptVersionCreateInput, "promptId" | "name">): string {
  return normalizePromptId(input.promptId, input.name);
}

function normalizePromptId(promptId: string | undefined, name: string): string {
  const explicit = promptId?.trim();
  if (explicit) {
    return explicit;
  }
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `prompt_${slug}` : `prompt_${stableFingerprint(name).slice(0, 8)}`;
}

function normalizePromptRole(role: PromptTemplateRole): PromptTemplateRole {
  if (PROMPT_ROLES.includes(role)) {
    return role;
  }
  throw new Error(`Unsupported prompt role: ${role}`);
}

function normalizePromptVariables(variables: readonly PromptVariable[], template: string): NormalizedPromptVariable[] {
  const byName = new Map<string, NormalizedPromptVariable>();
  for (const variable of variables) {
    const name = variable.name.trim();
    if (!name) {
      throw new Error("Prompt variable name is required.");
    }
    if (byName.has(name)) {
      throw new Error(`Duplicate prompt variable: ${name}`);
    }
    byName.set(name, normalizePromptVariable(variable, name));
  }

  for (const name of promptVariablesFromTemplate(template)) {
    if (!byName.has(name)) {
      byName.set(name, { name, type: "string", required: true });
    }
  }

  return Array.from(byName.values()).sort((left, right) => left.name.localeCompare(right.name));
}

function normalizePromptVariable(variable: PromptVariable, name: string): NormalizedPromptVariable {
  const type = variable.type ?? "string";
  if (!PROMPT_VARIABLE_TYPES.includes(type)) {
    throw new Error(`Unsupported prompt variable type for ${name}: ${type}`);
  }
  const normalized = cleanObject({
    name,
    type,
    required: variable.required ?? variable.defaultValue === undefined,
    description: variable.description,
    defaultValue: variable.defaultValue
  }) as unknown as NormalizedPromptVariable;
  if (normalized.defaultValue !== undefined) {
    coercePromptVariableValue(normalized, normalized.defaultValue);
  }
  return normalized;
}

function promptVariablesFromTemplate(template: string): string[] {
  return uniqueStrings(Array.from(template.matchAll(PLACEHOLDER_PATTERN)).map((match) => match[1]!));
}

function promptVariablesForRender(version: PromptVersion): NormalizedPromptVariable[] {
  return normalizePromptVariables(version.variables, version.template);
}

function promptRenderValues(input: PromptRenderInput | Record<string, JsonValue | undefined>): Record<string, JsonValue | undefined> {
  if (isJsonObject(input) && Object.keys(input).length === 1 && "values" in input) {
    return isJsonObject(input.values) ? input.values : {};
  }
  return isJsonObject(input) ? input : {};
}

function coercePromptVariableValue(variable: NormalizedPromptVariable, value: JsonValue): JsonValue {
  if (variable.type === "json") {
    if (typeof value === "string") {
      try {
        return JSON.parse(value) as JsonValue;
      } catch {
        return value;
      }
    }
    return value;
  }
  if (variable.type === "string") {
    if (typeof value === "object" && value !== null) {
      throw new Error(`Prompt variable '${variable.name}' must be a string-compatible primitive.`);
    }
    return String(value);
  }
  if (variable.type === "number") {
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
    if (!Number.isFinite(parsed)) {
      throw new Error(`Prompt variable '${variable.name}' must be a number.`);
    }
    return parsed;
  }
  if (variable.type === "boolean") {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase())) {
      return value.toLowerCase() === "true";
    }
    throw new Error(`Prompt variable '${variable.name}' must be a boolean.`);
  }
  return value;
}

function promptValueToString(value: JsonValue): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return stableStringify(value);
}

function promptFingerprint(input: NormalizedPromptVersionInput): string {
  return stableFingerprint(cleanObject({
    promptId: input.promptId,
    name: input.name,
    role: input.role,
    template: input.template,
    model: input.model ?? null,
    variables: input.variables.map(promptVariableToJson),
    tags: [...input.tags],
    metadata: input.metadata ?? null
  }));
}

function promptVersionComparable(version: PromptVersion): JsonObject {
  return cleanObject({
    promptId: version.promptId,
    name: version.name,
    role: version.role,
    template: version.template,
    model: version.model,
    variables: version.variables.map(promptVariableToJson),
    tags: [...version.tags],
    metadata: version.metadata
  });
}

function promptVariableToJson(variable: PromptVariable): JsonObject {
  return cleanObject({
    name: variable.name,
    type: variable.type ?? "string",
    required: variable.required ?? variable.defaultValue === undefined,
    description: variable.description,
    defaultValue: variable.defaultValue
  });
}

function promptVersionDiffItemToJson(change: PromptVersionDiffItem): JsonObject {
  return cleanObject({
    path: change.path,
    status: change.status,
    before: change.before,
    after: change.after
  });
}

function filterPromptVersions(versions: readonly PromptVersion[], filter?: PromptVersionFilter | string): PromptVersion[] {
  const normalized = normalizePromptFilter(filter);
  const tags = uniqueStrings([...(normalized.tag !== undefined ? [normalized.tag] : []), ...(normalized.tags ?? [])]);
  const filtered = sortedPromptVersions(versions).filter((version) => {
    return (
      (normalized.promptId === undefined || version.promptId === normalizePromptId(normalized.promptId, normalized.promptId)) &&
      (tags.length === 0 || tags.every((tag) => version.tags.includes(tag)))
    );
  });
  return lastN(filtered, normalized.limit);
}

function normalizePromptFilter(filter?: PromptVersionFilter | string): PromptVersionFilter {
  if (typeof filter === "string") {
    return { promptId: filter };
  }
  return filter ?? {};
}

function latestPromptVersion(versions: readonly PromptVersion[], promptId: string): PromptVersion | undefined {
  return sortedPromptVersions(versions.filter((version) => version.promptId === promptId)).at(-1);
}

function sortedPromptVersions(versions: readonly PromptVersion[]): PromptVersion[] {
  return [...versions].sort((left, right) => {
    const prompt = left.promptId.localeCompare(right.promptId);
    if (prompt !== 0) return prompt;
    if (left.version !== right.version) return left.version - right.version;
    return left.createdAt.localeCompare(right.createdAt);
  });
}

function diffJson(left: JsonValue, right: JsonValue, pathPrefix: string): PromptVersionDiffItem[] {
  if (stableStringify(left) === stableStringify(right)) {
    return [];
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const keys = uniqueStrings([...Object.keys(left), ...Object.keys(right)]).sort();
    return keys.flatMap((key) => {
      const pathValue = `${pathPrefix}.${key}`;
      if (!(key in left)) {
        return [{ path: pathValue, status: "added" as const, after: right[key] ?? null }];
      }
      if (!(key in right)) {
        return [{ path: pathValue, status: "removed" as const, before: left[key] ?? null }];
      }
      return diffJson(left[key] ?? null, right[key] ?? null, pathValue);
    });
  }
  return [{ path: pathPrefix, status: "changed", before: left, after: right }];
}

function isPromptVersion(value: unknown): value is PromptVersion {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.promptId === "string" &&
    typeof value.version === "number" &&
    typeof value.fingerprint === "string" &&
    typeof value.name === "string" &&
    PROMPT_ROLES.includes(value.role as PromptTemplateRole) &&
    typeof value.template === "string" &&
    Array.isArray(value.variables) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string"
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
