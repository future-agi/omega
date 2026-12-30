import { readStudioResponse, StudioReplyError } from "./studio-response.js";
import { bearerMask, BearerKeyCollision } from "./bearer-spellings.js";
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import type { EvalJudgeKind, EvalJudgeSpec } from "@omega/core";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { studioConnection, StudioUsageError as UsageError } from "./studio-connection.js";

export interface EvaluatorsCommandIo { readonly stdout?: (text: string) => void }
export const EVALUATORS_COMMAND_USAGE = [
  "omega evaluators add <file.json> --name <name> [--force] [--store <dir>]",
  "omega evaluators list [--json] [--store <dir>]",
  "omega evaluators show <name> [--json] [--store <dir>]",
  "omega evaluators remove <name> [--store <dir>]",
  "omega evaluators push <name> [--description <text>] [--server <url> --token-file <path>] [--timeout <s>] [--json] [--store <dir>]",
  "omega evaluators pull <name>[@<version>] [--force] [--server <url> --token-file <path>] [--timeout <s>] [--json] [--store <dir>]",
  "omega evaluators apply <suite.json> --evaluator <name>[,<name>...] --out <new-suite.json> [--store <dir>]"
];
const STUDIO_EVALUATOR_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}(?![\s\S])/;
const STUDIO_EVALUATOR_JUDGE_MAX_BYTES = 65536;
const STUDIO_EVALUATOR_ERROR_CODES = ["invalid_evaluator", "evaluator_not_found", "version_not_found", "payload_too_large"] as const;
const KINDS: readonly EvalJudgeKind[] = ["output.contains", "output.exact", "output.regex", "tool.called", "tool.not_called", "tool.sequence", "tool.success_rate", "tool.use_correctness", "model.route", "model.judge", "model-judge", "trace.includes", "trace.excludes", "trace.max_turns"];
class RegistryError extends Error { constructor(readonly code: string, message: string) { super(message); } }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
// ownField throws on null or undefined, as value[key] does; replies and optional params may be either, so read them through this.
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function validName(name: string): string { requireValue(regExpTest(STUDIO_EVALUATOR_NAME_PATTERN, name), "Invalid evaluator name."); return name; }
function finiteJson(value: unknown): boolean {
  return typeof value === "number" ? Number.isFinite(value) : Array.isArray(value) ? value.every(finiteJson) : object(value) ? Object.values(value).every(finiteJson) : true;
}
function judgeSpec(value: unknown): EvalJudgeSpec {
  requireValue(object(value), "Evaluator must be a JSON object.");
  requireValue(Object.keys(value).every((key) => ["kind", "id", "weight", "threshold", "required", "params", "usesReference"].includes(key)), "Unknown evaluator field.");
  requireValue(KINDS.includes(ownField(value, "kind") as EvalJudgeKind), "Invalid evaluator kind.");
  for (const [key, type] of [["id", "string"], ["weight", "number"], ["threshold", "number"], ["required", "boolean"]] as const) {
    requireValue(!Object.hasOwn(value, key) || typeof ownField(value, key) === type, `Invalid evaluator ${key}.`);
  }
  requireValue(!Object.hasOwn(value, "params") || object(ownField(value, "params")), "Evaluator params must be an object.");
  requireValue(finiteJson(value), "Evaluator numbers must be finite."); checkUsesReference(value);
  return value as unknown as EvalJudgeSpec;
}
function parse(text: string): unknown { try { return JSON.parse(text) as unknown; } catch { throw new UsageError("Invalid JSON."); } }
async function readJudge(file: string): Promise<EvalJudgeSpec> {
  const handle = await open(file, "r"), buffer = Buffer.alloc(65537);
  try {
    let length = 0;
    while (length < buffer.length) { const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null); if (!bytesRead) break; length += bytesRead; }
    requireValue(length <= 65536, "Evaluator exceeds 64 KiB.");
    return judgeSpec(parse(buffer.toString("utf8", 0, length)));
  } finally { await handle.close(); }
}
function canonical(value: unknown): string {
  // A structural key built without JSON.stringify (an inherited toJSON could change it): strings as their code
  // points, every value tagged with its type, object keys sorted and read as own fields.
  const text = (s: string) => [...s].map((ch) => ch.codePointAt(0)).join(".");
  if (object(value)) return `object{${Object.keys(value).sort().map((key) => `${text(key)}=${canonical(ownField(value, key))}`).join(",")}}`;
  if (Array.isArray(value)) return `array[${value.map(canonical).join(",")}]`;
  return typeof value === "string" ? `string:${text(value)}` : `${value === null ? "null" : typeof value}:${String(value)}`;
}
async function remoteEvaluator(action: string, target: string, store: string, options: Map<string, string>, out: (text: string) => void): Promise<void> {
  // The version only from an own second part: an inherited Array.prototype[1] must not choose the endpoint.
  const parts = splitLiteral(target, "@"), name = validName(parts[0]!), requested = parts.length === 2 && Object.hasOwn(parts, 1) ? parts[1] : undefined;
  requireValue(parts.length === 1 || (action === "pull" && parts.length === 2 && requested !== undefined && regExpTest(/^[1-9][0-9]*(?![\s\S])/, requested) && Number.isSafeInteger(Number(requested))), "Invalid evaluator version.");
  const { server: raw, readToken } = studioConnection("EVALUATORS", options);
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError("Invalid evaluator server URL."); }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  requireValue((url.protocol === "https:" || (url.protocol === "http:" && loopback)) && !url.username && !url.password && !raw.includes("?") && !raw.includes("#") && !regExpTest(/^[^/]*\/\/[^/]*@/, raw), "Server must use HTTPS (HTTP only on loopback), without credentials, query or fragment.");
  const timeoutMs = Math.ceil(Number(options.get("--timeout") ?? "30") * 1000), description = options.get("--description");
  requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, "Invalid --timeout seconds.");
  requireValue(description === undefined || ([...description].length <= 500 && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, description)), "Description must be at most 500 printable characters.");
  const body = action === "push" ? { name, judge: await readJudge(join(store, `${name}.json`)), ...(description === undefined ? {} : { description }) } : undefined;
  const token = await readToken();
  // RFC 6750 b64token characters only: such a token can never collide with JSON syntax, so --json redaction stays valid JSON.
  requireValue(token.length > 0 && regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one bearer token: at least 20 of letters, digits and -._~+/, with optional trailing =.");
  const { redact, redactValue, serialized } = bearerMask(token);
  const base = regExpReplace(url.pathname, /\/+$/, "");
  url.pathname = `${base.endsWith("/studio/v1") ? base : `${base}/studio/v1`}/evaluators${action === "push" ? "" : `/${encodeURIComponent(name)}${requested === undefined ? "" : `/versions/${requested}`}`}`;
  let response: Response, answer: unknown;
  try {
    response = await fetch(url, { method: action === "push" ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    answer = await readStudioResponse(response, STUDIO_EVALUATOR_ERROR_CODES);
  } catch (error) {
    if (error instanceof StudioReplyError) throw error;
    throw new RegistryError("request_failed", "Evaluator request failed, timed out, redirected, or returned invalid JSON.");
  }
  const version = field(answer, "version");
  if ((response.status !== 200 && !(action === "push" && response.status === 201)) || field(answer, "name") !== name || typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0 || (requested !== undefined && version !== Number(requested))) throw new RegistryError("invalid_evaluator", "Invalid evaluator response metadata.");
  let judge: EvalJudgeSpec;
  try { judge = judgeSpec(field(answer, "judge")); } catch { throw new RegistryError("invalid_evaluator", "Invalid server evaluator judge."); }
  // Never store a judge that carries our bearer token (a reflecting server): the token stays a header only.
  const text = JSON.stringify(judge);
  // RFC 6750 characters and %HH escapes survive JSON.stringify verbatim in keys, strings and serialized numbers.
  if (redact(text) !== text) throw new RegistryError("invalid_evaluator", "The server evaluator contains this session's token; nothing was written.");
  if (Buffer.byteLength(text) > STUDIO_EVALUATOR_JUDGE_MAX_BYTES) throw new RegistryError("payload_too_large", "Server evaluator exceeds 64 KiB.");
  // Prepare output before persistence: a key collision must also leave the destination unchanged.
  const output = options.has("--json") ? `${serialized(JSON.stringify(redactValue(answer)))}\n` : `${redact(action === "pull" ? `Pulled ${name} version ${version}` : response.status === 201 ? `Pushed ${name} as version ${version}` : `${name} is unchanged at version ${version}`)}\n`;
  if (action === "pull") {
    const file = join(store, `${name}.json`); await mkdir(store, { recursive: true });
    if (options.has("--force")) {
      const temp = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(temp, text, { flag: "wx", mode: 0o600 }); await rename(temp, file); }
      catch (error) { if (ownField(error, "code") !== "EEXIST") await unlink(temp).catch(() => undefined); throw error; }
    } else await writeFile(file, text, { flag: "wx", mode: 0o600 });
  }
  out(output);
}
export async function evaluatorsCommand(args: readonly string[], io: EvaluatorsCommandIo = {}): Promise<number> {
  const out = ownField(io, "stdout") ?? ((text: string) => void process.stdout.write(text));
  if (!args.length || args[0] === "help" || args.includes("--help") || args.includes("-h")) { out(`${EVALUATORS_COMMAND_USAGE.join("\n")}\nEvaluator registry; default store .omega/evaluators. For push/pull, use --server and --token-file together. With neither flag, use OMEGA_EVALUATORS_SERVER and OMEGA_EVALUATORS_TOKEN_FILE together, or leave both unset to use the active profile. Timeout defaults to 30 s.\n`); return 0; }
  try {
    const action = args[0]!;
    requireValue(["add", "list", "show", "remove", "apply", "push", "pull"].includes(action), "Unknown evaluators action.");
    const allowed = ["--store", ...(["push", "pull"].includes(action) ? ["--server", "--token-file", "--timeout", "--json", action === "push" ? "--description" : "--force"] : action === "add" ? ["--name", "--force"] : action === "apply" ? ["--evaluator", "--out"] : ["list", "show"].includes(action) ? ["--json"] : [])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), "Unknown or repeated option.");
      const value = ["--json", "--force"].includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === (action === "list" ? 0 : 1), "Wrong number of arguments.");
    const store = options.get("--store") ?? ".omega/evaluators", target = positional[0]!;
    const lookup = (name: string) => readJudge(join(store, `${validName(name)}.json`));
    if (action === "push" || action === "pull") { await remoteEvaluator(action, target, store, options, out); return 0; }
    if (action === "add") {
      const name = validName(options.get("--name") ?? ""), judge = await readJudge(target), file = join(store, `${name}.json`);
      const text = JSON.stringify(judge);
      requireValue(Buffer.byteLength(text) <= 65536, "Stored evaluator exceeds 64 KiB.");
      await mkdir(store, { recursive: true });
      if (options.has("--force")) {
        // Replace atomically: write a create-only temp file beside it, then rename over; the old evaluator stays on failure.
        const temp = `${file}.${randomUUID()}.tmp`;
        try { await writeFile(temp, text, { flag: "wx", mode: 0o600 }); await rename(temp, file); }
        // Remove the temp file only if this run created it: an EEXIST means another file holds that name; leave it alone.
        catch (error) { if (ownField(error, "code") !== "EEXIST") await unlink(temp).catch(() => undefined); throw error; }
      } else await writeFile(file, text, { flag: "wx", mode: 0o600 });
      out(`Added ${name}.\n`);
    } else if (action === "list") {
      const files = await readdir(store).catch((error: unknown) => { if (ownField(error, "code") === "ENOENT") return []; throw error; });
      const rows: { name: string; kind: EvalJudgeKind; description?: string }[] = [];
      for (const file of files.sort()) {
        if (!file.endsWith(".json")) continue;
        const name = file.substring(0, file.length - 5);
        if (!regExpTest(/^[a-z][a-z0-9-]{0,39}(?![\s\S])/, name)) continue;
        const judge = await lookup(name), description = field(ownField(judge, "params"), "description");
        rows.push({ name, kind: judge.kind, ...(typeof description === "string" ? { description } : {}) });
      }
      out(options.has("--json") ? `${JSON.stringify(rows)}\n` : rows.length ? `${rows.map((row) => `${row.name}  ${row.kind}${typeof ownField(row, "description") === "string" ? `  ${printable(ownField(row, "description") as string)}` : ""}`).join("\n")}\n` : "(no evaluators)\n");
    } else if (action === "show") {
      out(`${JSON.stringify(await lookup(target), null, options.has("--json") ? undefined : 2)}\n`);
    } else if (action === "remove") {
      await unlink(join(store, `${validName(target)}.json`)); out(`Removed ${target}.\n`);
    } else {
      const names = (options.get("--evaluator") ?? "").split(",").map(validName), destination = options.get("--out");
      requireValue(destination, "--out is required.");
      const suite = parse(await readFile(target, "utf8"));
      requireValue(object(suite), "Suite must be an object.");
      const id = ownField(suite, "id"), cases = ownField(suite, "cases"), existing = ownField(suite, "judges");
      requireValue(typeof id === "string" && id.length > 0 && Array.isArray(cases) && cases.length > 0, "Suite needs id and nonempty cases.");
      requireValue(!Object.hasOwn(suite, "judges") || Array.isArray(existing), "Suite judges must be an array.");
      const judges = (Array.isArray(existing) ? existing : []).map((judge) => suiteJudge(judgeSpec(judge), "A judge of the suite"));
      // A judge's identity without its id: an id-less evaluator matches an already-applied copy even when an earlier
      // apply stamped it with another registry name.
      const withoutId = (value: unknown) => canonical(Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => key !== "id")));
      const seen = new Set(judges.map(withoutId));
      for (const name of names) {
        const judge = suiteJudge(await lookup(name), name), explicit = ownField(judge, "id"), candidate = { ...judge, id: explicit ?? name };
        const duplicate = explicit === undefined ? seen.has(withoutId(judge))
          : judges.some((current) => ownField(current, "id") === explicit || canonical(current) === canonical(candidate));
        if (!duplicate && !judges.some((current) => ownField(current, "id") === candidate.id)) { judges.push(candidate); seen.add(withoutId(candidate)); }
      }
      await writeFile(destination, `${JSON.stringify({ ...suite, judges }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      out("Wrote evaluator suite.\n");
    }
    return 0;
  } catch (error) {
    if (error instanceof StudioReplyError) { out(`error: ${error.message}\n`); return 1; }
    if (error instanceof BearerKeyCollision) { out(`error: invalid_evaluator: ${error.message}\n`); return 1; }
    if (error instanceof RegistryError) { out(`error: ${error.code}: ${error.message}\n`); return 1; }
    const usage = error instanceof UsageError || ownField(error, "code") === "EEXIST";
    const prefix = args[0] === "push" || args[0] === "pull" ? `${usage ? "invalid_evaluator" : "request_failed"}: ` : "";
    out(`error: ${prefix}${error instanceof UsageError ? error.message : ownField(error, "code") === "ENOENT" ? "Evaluator or input file not found." : usage ? "Destination already exists." : "Evaluator filesystem operation failed."}\n`);
    return usage ? 2 : 1;
  }
}

/** Text for a terminal: control characters (C0, DEL, C1) and line breaks become spaces, so no escape sequence is emitted. */
function printable(text: string): string {
  let out = "";
  for (const ch of text) { const code = ch.codePointAt(0) ?? 0; out += code < 0x20 || (code >= 0x7f && code < 0xa0) ? " " : ch; }
  return out;
}

/** A dataset judge: the row's expected answer is its text, so the file gives none (the server's own rule). */
function checkUsesReference(value: Record<string, unknown>): void {
  const uses = field(value, "usesReference"), expected = ["text", "all", "any"].find((key) => field(field(value, "params"), key) !== undefined);
  requireValue(uses === undefined || typeof uses === "boolean", "Invalid evaluator usesReference: true or false.");
  requireValue(uses !== true || ["output.exact", "output.contains"].includes(String(ownField(value, "kind"))), "Only output.exact and output.contains take usesReference.");
  requireValue(uses !== true || expected === undefined, `usesReference compares with each row's expected answer. Leave ${expected} out of params.`);
}

/** A judge for a suite file, which has no dataset rows for `usesReference` to read. */
function suiteJudge(judge: EvalJudgeSpec, name: string): EvalJudgeSpec {
  requireValue(!Object.hasOwn(judge, "usesReference"), `${name} has usesReference: it compares with the expected answers of a dataset, and a suite has none. Push it and use it with omega experiment start --evaluator, or give the case its own text.`);
  return judge;
}
