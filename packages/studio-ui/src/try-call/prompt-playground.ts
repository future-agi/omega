import {
  STUDIO_CALL_TRY_MESSAGE_LIMIT, STUDIO_CALL_TRY_TEXT_LIMIT,
  type StudioCallTryMessage, type StudioCallTryRequest, type StudioCallTryResult
} from "@omega/studio-protocol/client";
import { seconds, usd } from "../story/run-line.js";
import { isCut, type TryOrigin } from "./try-request.js";

export const PROMPT_SNAPSHOT_SCHEMA = "omega.prompt-playground/v1";
export const PLAYGROUND_MAX_TOKENS_LIMIT = 1_000_000;
const SNAPSHOT_MAX_VARS = 200;
const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const DIFF_CELL_LIMIT = 2_000_000;

export type PlaygroundMode = "single" | "ab";
export interface PromptVariant { readonly label: string; readonly system: string; readonly user: string }
export interface PlaygroundOverrides { readonly model: string; readonly temperature: string; readonly maxTokens: string }
export interface ValidatedPlaygroundOverrides { readonly model: string; readonly temperature: number | null | undefined; readonly maxTokens: number | undefined }
export interface InterpolateOptions { readonly missingStrategy?: "keep" | "empty"; readonly keepEmpty?: boolean }
export type PromptDiffLineKind = "unchanged" | "removed" | "added";
export interface PromptDiffLine { readonly kind: PromptDiffLineKind; readonly text: string; readonly lineA: number | null; readonly lineB: number | null }
export interface PromptLineDiff { readonly lines: readonly PromptDiffLine[]; readonly added: number; readonly removed: number; readonly unchanged: number; readonly equal: boolean }
export interface PromptVariantDiff { readonly system: PromptLineDiff; readonly user: PromptLineDiff; readonly hasChanges: boolean }
export interface PromptOutputComparison {
  readonly latencyDeltaMs: number; readonly latencySummary: string;
  readonly tokenDelta: number | null; readonly tokenSummary: string | null;
  readonly costDeltaUsd: number | null; readonly costSummary: string | null;
  readonly replyDiff: PromptLineDiff;
}
export interface PromptSnapshot {
  readonly schema: typeof PROMPT_SNAPSHOT_SCHEMA;
  readonly exportedAt: string;
  readonly source: { readonly runId: string; readonly callId: string; readonly nodeId: string };
  readonly mode: PlaygroundMode;
  readonly overrides: PlaygroundOverrides;
  readonly variables: Readonly<Record<string, string>>;
  readonly variantA: PromptVariant;
  readonly variantB: PromptVariant;
}

const isRec = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === null || p === Object.prototype;
};
const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const isStr = (v: unknown): v is string => typeof v === "string";

export function safeVariableMap(vars: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const safe = Object.create(null) as Record<string, string>;
  if (vars && typeof vars === "object") {
    for (const k of Object.keys(vars)) if (!FORBIDDEN.has(k) && Object.hasOwn(vars, k) && isStr(vars[k])) safe[k] = vars[k]!;
  }
  return safe;
}

export function extractPromptVariables(templates: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of templates) {
    VAR_RE.lastIndex = 0;
    for (let m = VAR_RE.exec(t); m; m = VAR_RE.exec(t)) {
      const n = m[1];
      if (n && !FORBIDDEN.has(n) && !seen.has(n)) { seen.add(n); out.push(n); }
    }
  }
  return out;
}

export const extractTemplateVariables = (template: string): string[] => extractPromptVariables([template]);

export function interpolateTemplate(
  template: string, variables: Readonly<Record<string, string | undefined>>, options: InterpolateOptions = {}
): string {
  const empty = options.missingStrategy === "empty", keepEmpty = options.keepEmpty === true, safe = safeVariableMap(variables);
  VAR_RE.lastIndex = 0;
  return template.replace(VAR_RE, (raw, name: string) => {
    if (FORBIDDEN.has(name) || !Object.hasOwn(safe, name)) return empty ? "" : raw;
    return safe[name] === "" && keepEmpty ? (empty ? "" : raw) : safe[name]!;
  });
}

export function findMissingVariables(templates: readonly string[], variables: Readonly<Record<string, string | undefined>>): string[] {
  const safe = safeVariableMap(variables);
  return extractPromptVariables(templates).filter((n) => !Object.hasOwn(safe, n) || safe[n] === "");
}

export function validatePlaygroundOverrides(
  overrides: PlaygroundOverrides, originTemperature: number | null = null
): { readonly validated: ValidatedPlaygroundOverrides } | { readonly problem: string } {
  const model = overrides.model.trim(), tRaw = overrides.temperature.trim(), mRaw = overrides.maxTokens.trim();
  if (!model || model.length > 200 || /\s/.test(model)) return { problem: "Invalid model." };
  let temperature: number | null | undefined = originTemperature === null ? undefined : null;
  if (tRaw !== "") {
    const n = Number(tRaw);
    if (!Number.isFinite(n) || n < 0 || n > 2) return { problem: "Temperature must be 0 to 2." };
    temperature = n;
  }
  let maxTokens: number | undefined;
  if (mRaw !== "") {
    const n = Number(mRaw);
    if (!/^[1-9]\d{0,6}$/.test(mRaw) || !Number.isSafeInteger(n) || n > PLAYGROUND_MAX_TOKENS_LIMIT) {
      return { problem: `maxTokens must be 1..${PLAYGROUND_MAX_TOKENS_LIMIT}.` };
    }
    maxTokens = n;
  }
  return { validated: { model, temperature, maxTokens } };
}

export function buildPlaygroundTryRequest(options: {
  readonly origin: TryOrigin; readonly prompt: PromptVariant; readonly variables: Readonly<Record<string, string | undefined>>;
  readonly overrides: PlaygroundOverrides; readonly tools?: readonly string[] | undefined; readonly missingStrategy?: "keep" | "empty";
}): { readonly request: StudioCallTryRequest; readonly maxTokens: number | undefined; readonly resolvedSystem: string; readonly resolvedUser: string } | { readonly problem: string } {
  const check = validatePlaygroundOverrides(options.overrides, options.origin.temperature);
  if ("problem" in check) return check;
  const { model, temperature, maxTokens } = check.validated;
  const { origin, tools } = options;
  if (tools && origin.tools && tools.some((t) => !origin.tools!.includes(t))) return { problem: "Invalid tools." };
  // A value that was typed and taken away again is one that was never given: its braces stay.
  const io: InterpolateOptions = { keepEmpty: true, ...(options.missingStrategy ? { missingStrategy: options.missingStrategy } : {}) };
  const resolvedSystem = interpolateTemplate(options.prompt.system, options.variables, io);
  const resolvedUser = interpolateTemplate(options.prompt.user, options.variables, io);
  if (resolvedSystem.length > STUDIO_CALL_TRY_TEXT_LIMIT || resolvedUser.length > STUDIO_CALL_TRY_TEXT_LIMIT) {
    return { problem: `Prompt exceeds ${STUDIO_CALL_TRY_TEXT_LIMIT} chars.` };
  }
  let messages: StudioCallTryMessage[] | undefined;
  if (resolvedSystem !== (origin.messages[origin.systemAt]?.content ?? "") || resolvedUser !== (origin.messages[origin.userAt]?.content ?? "")) {
    if (origin.messages.some((_, i) => isCut(origin, i))) return { problem: "Recorded message was cut." };
    const built = origin.messages.map((m, i) => (i === origin.systemAt ? { ...m, content: resolvedSystem } : i === origin.userAt ? { ...m, content: resolvedUser } : m));
    if (origin.systemAt < 0 && resolvedSystem) built.unshift({ role: "system", content: resolvedSystem });
    if (origin.userAt < 0 && resolvedUser) built.push({ role: "user", content: resolvedUser });
    if (!built.length || built.length > STUDIO_CALL_TRY_MESSAGE_LIMIT) return { problem: "Invalid message count." };
    messages = built;
  }
  const baseTools = origin.offered ?? origin.tools;
  const toolsChanged = tools && origin.tools && JSON.stringify([...tools].sort()) !== JSON.stringify([...(baseTools ?? [])].sort());
  return {
    request: {
      ...(model !== origin.model ? { model } : {}),
      ...(temperature !== undefined && temperature !== origin.temperature ? { temperature } : {}),
      ...(messages ? { messages } : {}),
      ...(toolsChanged ? { tools: [...tools] } : {})
    },
    maxTokens, resolvedSystem, resolvedUser
  };
}

export function diffPromptLines(promptA: string, promptB: string): PromptLineDiff {
  const a = promptA ? promptA.replace(/\r\n/g, "\n").split("\n") : [];
  const b = promptB ? promptB.replace(/\r\n/g, "\n").split("\n") : [];
  let pre = 0, suf = 0, added = 0, removed = 0, unchanged = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const midA = a.slice(pre, a.length - suf), midB = b.slice(pre, b.length - suf), m = midA.length, n = midB.length;
  const lines: PromptDiffLine[] = [];
  const push = (kind: PromptDiffLineKind, text: string, lineA: number | null, lineB: number | null) => {
    lines.push({ kind, text, lineA, lineB });
    if (kind === "added") added++; else if (kind === "removed") removed++; else unchanged++;
  };
  for (let i = 0; i < pre; i++) push("unchanged", a[i]!, i + 1, i + 1);
  if (!m || !n || m * n > DIFF_CELL_LIMIT) {
    midA.forEach((t, i) => push("removed", t, pre + i + 1, null));
    midB.forEach((t, j) => push("added", t, null, pre + j + 1));
  } else {
    const cols = n + 1, dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
      dp[i * cols + j] = midA[i] === midB[j] ? dp[(i + 1) * cols + j + 1]! + 1 : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!);
    }
    for (let i = 0, j = 0; i < m || j < n;) {
      if (i < m && j < n && midA[i] === midB[j]) { push("unchanged", midA[i]!, pre + i + 1, pre + j + 1); i++; j++; }
      else if (i < m && (j >= n || dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!)) { push("removed", midA[i]!, pre + i + 1, null); i++; }
      else { push("added", midB[j]!, null, pre + j + 1); j++; }
    }
  }
  for (let k = 0; k < suf; k++) push("unchanged", a[a.length - suf + k]!, a.length - suf + k + 1, b.length - suf + k + 1);
  return { lines, added, removed, unchanged, equal: !added && !removed };
}

export function diffPromptVariants(a: PromptVariant, b: PromptVariant): PromptVariantDiff {
  const system = diffPromptLines(a.system, b.system), user = diffPromptLines(a.user, b.user);
  return { system, user, hasChanges: !system.equal || !user.equal };
}

export function compareTryOutputs(a: StudioCallTryResult, b: StudioCallTryResult): PromptOutputComparison {
  const fmt = (d: number | null, zero: string, fn: (n: number) => string) =>
    d === null ? null : d === 0 ? zero : `${d > 0 ? "+" : "-"}${fn(Math.abs(d))} vs A`;
  const latencyDeltaMs = b.durationMs - a.durationMs;
  const tA = a.usage?.totalTokens ?? null, tB = b.usage?.totalTokens ?? null;
  const tokenDelta = tA !== null && tB !== null ? tB - tA : null;
  const costDeltaUsd = a.costUsd !== null && b.costUsd !== null ? Number((b.costUsd - a.costUsd).toFixed(10)) : null;
  return {
    latencyDeltaMs, latencySummary: fmt(latencyDeltaMs, "same latency", seconds)!,
    tokenDelta, tokenSummary: fmt(tokenDelta, "same tokens", (n) => `${n} tokens`),
    costDeltaUsd, costSummary: fmt(costDeltaUsd, "same cost", usd),
    replyDiff: diffPromptLines(a.reply, b.reply)
  };
}

export function buildPromptSnapshotJson(input: Omit<PromptSnapshot, "schema" | "exportedAt"> & { readonly exportedAt?: string }): string {
  const safe = safeVariableMap(input.variables), variables: Record<string, string> = {};
  for (const k of Object.keys(safe).sort()) variables[k] = safe[k]!;
  return `${JSON.stringify({
    schema: PROMPT_SNAPSHOT_SCHEMA,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    source: input.source, mode: input.mode, overrides: input.overrides, variables, variantA: input.variantA, variantB: input.variantB
  }, null, 2)}\n`;
}

const readVar = (v: unknown): PromptVariant | null => {
  if (!isRec(v)) return null;
  const l = own(v, "label"), s = own(v, "system"), u = own(v, "user");
  return isStr(l) && l.trim() && l.length <= 80 && isStr(s) && s.length <= STUDIO_CALL_TRY_TEXT_LIMIT && isStr(u) && u.length <= STUDIO_CALL_TRY_TEXT_LIMIT
    ? { label: l, system: s, user: u } : null;
};

export function parsePromptSnapshotJson(raw: string): { readonly snapshot: PromptSnapshot } | { readonly problem: string } {
  let p: unknown;
  try { p = JSON.parse(raw); } catch { return { problem: "Snapshot must be valid JSON." }; }
  if (!isRec(p) || own(p, "schema") !== PROMPT_SNAPSHOT_SCHEMA) return { problem: "Invalid snapshot schema." };
  const mode = own(p, "mode"), o = own(p, "overrides"), rv = own(p, "variables"), a = readVar(own(p, "variantA")), b = readVar(own(p, "variantB"));
  if ((mode !== "single" && mode !== "ab") || !isRec(o) || !isRec(rv) || !a || !b) return { problem: "Invalid snapshot." };
  const model = own(o, "model"), temperature = own(o, "temperature"), maxTokens = own(o, "maxTokens");
  if (!isStr(model) || !isStr(temperature) || !isStr(maxTokens)) return { problem: "Invalid overrides." };
  const ov = validatePlaygroundOverrides({ model, temperature, maxTokens }, null);
  if ("problem" in ov) return ov;
  const keys = Object.keys(rv).filter((k) => !FORBIDDEN.has(k));
  if (keys.length > SNAPSHOT_MAX_VARS) return { problem: "Too many variables." };
  const variables = Object.create(null) as Record<string, string>;
  for (const k of keys) {
    if (!isStr(rv[k]) || rv[k].length > STUDIO_CALL_TRY_TEXT_LIMIT) return { problem: "Invalid variable." };
    variables[k] = rv[k];
  }
  const rs = own(p, "source"), s = isRec(rs) ? rs : {}, ea = own(p, "exportedAt");
  const str = (k: string) => { const v = own(s, k); return isStr(v) ? v : ""; };
  return {
    snapshot: {
      schema: PROMPT_SNAPSHOT_SCHEMA, exportedAt: isStr(ea) ? ea : new Date().toISOString(), mode,
      source: { runId: str("runId"), callId: str("callId"), nodeId: str("nodeId") },
      overrides: { model, temperature, maxTokens }, variables, variantA: a, variantB: b
    }
  };
}
