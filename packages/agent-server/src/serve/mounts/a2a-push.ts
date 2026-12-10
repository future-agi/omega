import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

export class PushConfigError extends Error {
  constructor(readonly status: number, readonly code: number, message: string) { super(message); }
}
const invalid = () => new PushConfigError(400, -32602, "Invalid or unsupported parameters");
// Names the refused field only; the value (a scheme or credentials) is never echoed.
const invalidField = (field: string) => new PushConfigError(400, -32602, `Invalid or unsupported parameters: ${field}`);
const missing = () => new PushConfigError(404, -32001, "Task not found");
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const identifier = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(v);
export interface PushConfig {
  id: string; taskId: string; url: string; token?: string;
  authentication?: { scheme?: string; schemes?: string[]; credentials?: string };
}
export type PushConfigInput = Omit<PushConfig, "id" | "taskId"> & { id?: string };
/** Internal delivery-facing store: callers must authorize first; returned snapshots contain credentials. */
export interface PushConfigStore {
  list(taskId: string): PushConfig[];
  set(taskId: string, config: PushConfigInput): PushConfig;
  delete(taskId: string, id: string): void;
  /** Clone-returning stores expose a revision per config and per task's latest explicit registration. */
  revision?(taskId: string, id?: string): number | undefined;
}
type SavedConfig = { config: PushConfig; revision: number };
export class MemoryPushConfigStore implements PushConfigStore {
  private readonly tasks = new Map<string, { configs: Map<string, SavedConfig>; revision: number }>();
  private nextRevision = 0;
  list(taskId: string): PushConfig[] {
    return structuredClone([...(this.tasks.get(taskId)?.configs.values() ?? [])].map((saved) => saved.config));
  }
  revision(taskId: string, id?: string): number | undefined {
    const task = this.tasks.get(taskId);
    return id === undefined ? task?.revision : task?.configs.get(id)?.revision;
  }
  set(taskId: string, config: PushConfigInput): PushConfig {
    const task = this.tasks.get(taskId) ?? { configs: new Map<string, SavedConfig>(), revision: 0 }, id = config.id ?? randomUUID();
    if (!task.configs.has(id) && task.configs.size >= 10) throw invalid();
    const saved = structuredClone({ ...config, taskId, id }), revision = ++this.nextRevision;
    task.configs.set(id, { config: saved, revision }); task.revision = revision; this.tasks.set(taskId, task);
    return structuredClone(saved);
  }
  delete(taskId: string, id: string): void {
    const task = this.tasks.get(taskId); task?.configs.delete(id);
    if (task?.configs.size === 0) this.tasks.delete(taskId);
  }
}
const privateV4 = (host: string) => {
  const [a = 0, b = 0] = host.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};
function privateV6(host: string): boolean {
  const [left = "", right] = host.split("::"), start = left.split(":").filter(Boolean), end = (right ?? "").split(":").filter(Boolean);
  const words = [...start, ...Array<string>(right === undefined ? 0 : 8 - start.length - end.length).fill("0"), ...end]
    .map((word) => Number.parseInt(word, 16));
  const first = words[0]!;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || first >= 0xff00) return true;
  const mapped = words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;
  const compatible = words.slice(0, 6).every((word) => word === 0);
  const nat64 = first === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0);
  return (mapped || compatible || nat64) && privateV4(`${words[6]! >>> 8}.${words[6]! & 255}.${words[7]! >>> 8}.${words[7]! & 255}`);
}
function safeUrl(value: unknown): value is string {
  if (typeof value !== "string" || /[\u0000- \u007f\\#]/.test(value)) return false;
  try {
    const url = new URL(value), host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
    // WHATWG canonicalizes integer/octal/hex IPv4 and embedded IPv4 in IPv6 before classification.
    return url.protocol === "https:" && authority !== undefined && !authority.includes("@") &&
      !url.username && !url.password && !url.hash && host !== "localhost" && !host.endsWith(".localhost") &&
      !(isIP(host) === 4 && privateV4(host)) && !(isIP(host) === 6 && privateV6(host));
  } catch { return false; }
}
export const pushConfigMethods = ["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig", "tasks/pushNotificationConfig/set",
  "tasks/pushNotificationConfig/get", "tasks/pushNotificationConfig/list", "tasks/pushNotificationConfig/delete"] as const;
/** Own fields only: request bodies are parsed JSON, so inherited properties never count. */
const own = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;

/** RFC 9110 section 11.1: an auth-scheme is a token of tchar only. */
function authScheme(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      "!#$%&'*+-.^_`|~".includes(value.charAt(index)))) return false;
  }
  return true;
}
// IANA HTTP Authentication Scheme Registry entries that answer a server challenge, so cannot be sent pre-emptively.
const challengeSchemes = new Set(["digest", "negotiate", "ntlm", "mutual", "hoba", "scram-sha-1", "scram-sha-256"]);
const sendableScheme = (value: unknown): value is string => authScheme(value) && !challengeSchemes.has(value.toLowerCase());
/** Header-safe credentials: not blank, no CR, LF, NUL or other C0/C1 control character, one byte per character. */
function headerCredentials(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code > 0xff) return false;
  }
  return true;
}
export type PushAuthorization = { ok: true; value: string }
  | { ok: false; field: "authentication.scheme" | "authentication.schemes" | "authentication.credentials" };
/**
 * The `Authorization` value a push config's AuthenticationInfo sends (A2A sections 4.3.2-4.3.3), from own fields only.
 * Create refuses the named field and delivery sends nothing, so a stored config is either deliverable or refused.
 * Bearer keeps its canonical spelling; Basic and every other scheme go as written, followed by the credentials
 * unchanged (for Basic, the caller's base64 user:pass). A legacy `schemes` list uses its first sendable scheme and
 * is refused when any entry is not a token or none can be sent.
 */
export function pushAuthorization(auth: unknown): PushAuthorization {
  if (!object(auth)) return { ok: false, field: "authentication.scheme" };
  const scheme = own(auth, "scheme"), schemes = own(auth, "schemes"), credentials = own(auth, "credentials");
  let chosen: string | undefined;
  if (scheme !== undefined) {
    if (!sendableScheme(scheme)) return { ok: false, field: "authentication.scheme" };
    chosen = scheme;
  } else {
    chosen = Array.isArray(schemes) && schemes.length > 0 && schemes.every(authScheme) ? schemes.find(sendableScheme) : undefined;
    if (chosen === undefined) return { ok: false, field: "authentication.schemes" };
  }
  if (!headerCredentials(credentials)) return { ok: false, field: "authentication.credentials" };
  return { ok: true, value: `${chosen.toLowerCase() === "bearer" ? "Bearer" : chosen} ${credentials}` };
}

/** P1 is configuration only: no DNS, outbound calls, or capability promotion. */
export async function handlePushConfig(method: string, params: unknown,
  ctx: { taskVisible(taskId: string): Promise<boolean>; store: PushConfigStore }): Promise<unknown> {
  const index = (pushConfigMethods as readonly string[]).indexOf(method), modern = index < 4, operation = index % 4;
  if (index < 0) throw new PushConfigError(200, -32601, "Method not found");
  if (!object(params)) throw invalid();
  const taskId = modern || operation === 0 ? params.taskId : params.id;
  if (!identifier(taskId) || (modern && own(params, "tenant") !== undefined && own(params, "tenant") !== "") ||
    (!modern && params.metadata !== undefined && !object(params.metadata))) throw invalid();
  // Never consult or mutate the store for an absent or invisible task, including on list/delete.
  if (!await ctx.taskVisible(taskId)) throw missing();
  const shape = ({ id, url }: PushConfig) => modern ? { taskId, id, url } : { taskId, pushNotificationConfig: { id, url } };
  if (operation === 0) {
    const body = modern ? params : params.pushNotificationConfig;
    if (!object(body)) throw invalid();
    const url = own(body, "url"), token = own(body, "token");
    if (!safeUrl(url) || (body.id !== undefined && !identifier(body.id)) || (token !== undefined && typeof token !== "string")) throw invalid();
    const auth = own(body, "authentication");
    const config: PushConfigInput = { url: url as string, ...(token === undefined ? {} : { token: token as string }) };
    if (body.id !== undefined) config.id = body.id as string;
    if (auth !== undefined) {
      if (!object(auth)) throw invalid();
      // v1 names one `scheme`, 0.3 lists `schemes`; each is checked exactly as delivery will send it.
      const scheme = own(auth, "scheme"), schemes = own(auth, "schemes"), credentials = own(auth, "credentials");
      if (modern && scheme === undefined) throw invalidField("authentication.scheme");
      const sendable = pushAuthorization(modern ? { scheme, credentials } : { schemes, credentials });
      if (!sendable.ok) throw invalidField(sendable.field);
      config.authentication = modern ? { scheme: scheme as string, credentials: credentials as string }
        : { schemes: [...(schemes as string[])], credentials: credentials as string };
    }
    // Response allowlist intentionally omits both token and authentication, on create/get/list alike.
    return shape(ctx.store.set(taskId, config));
  }
  if (operation === 2) {
    const size = modern ? params.pageSize ?? 10 : 10, token = modern ? params.pageToken ?? "" : "";
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 100 || typeof token !== "string" ||
      (token !== "" && !identifier(token))) throw invalid();
    const all = ctx.store.list(taskId), cursor = token ? all.findIndex((config) => config.id === token) : -1;
    if (token && cursor === -1) throw invalid();
    const page = all.slice(cursor + 1, cursor + 1 + size);
    return modern ? { configs: page.map(shape), nextPageToken: cursor + 1 + page.length < all.length ? page.at(-1)!.id : "" }
      : all.map(shape);
  }
  const id = modern ? params.id : params.pushNotificationConfigId;
  if (!(id === undefined && !modern && operation === 1) && !identifier(id)) throw invalid();
  if (operation === 3) { ctx.store.delete(taskId, id as string); return modern ? {} : null; }
  // Legacy get without an ID selects the earliest remaining config deterministically.
  const found = ctx.store.list(taskId).find((config) => id === undefined || config.id === id);
  if (!found) throw missing();
  return shape(found);
}
