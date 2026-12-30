import { createHash } from "node:crypto";
import { setPresetDecision } from "../preset-decision.js";
import { canonicalJson, findProviderFileReference, PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE } from "@omega/core";
import { carriesMcpServers, STUDIO_MCP_SERVERS_REFUSAL, parseStudioEntryRunRequest, type JsonObject, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";
import { joinWithinRequest } from "./channel-tool-wait.js";
import { MCP_TOOL_SETTLE_MS, pendingInterrupts, settle, toolDecision, type SettleHooks } from "./mcp-tool-review.js";
import { roundId, roundQuestions, type McpRoundQuestion } from "./mcp-rounds.js";
import { isRelayQuestion, RelayFault } from "./mcp-relay.js";
import { resolveInterrupt, StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { APPROVAL_SCHEMA, matchesFormContent } from "./mcp-form-questions.js";
import type { ServeMount, ServeMountContext } from "./types.js";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipals } from "../ask-principal.js";
import { runCallerHeader, serveRunCallers } from "../auth/run-caller.js";
import { MCP_ROUND_NOT_APPLIED, type McpContinuationBinding } from "./mcp-continuation.js";
import { forwardTraceContext, receiptActor } from "./studio.js";
import { ranWithPreset, resolvePresetTarget, resolveTarget, type AssistantTarget } from "./assistant-target.js";
import { isPresetId, isToolName, listPresets, takesModel } from "./mcp-assistants.js";

const VERSION = "2025-11-25";
const APPROVAL_VERSION = "2026-07-28";
const VERSIONS = new Set(["2025-03-26", "2025-06-18", VERSION]);
const LIMIT = 1024 * 1024;
/** The reason an MCP approval form's reject (`approved: false`) is sent to Studio with: the form asks only `approved`, and Studio refuses a reject without a reason. */
const MCP_APPROVAL_REJECT_REASON = "Rejected by the MCP client.";
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
class McpFault extends Error {
  constructor(readonly status: number, readonly code: number, message: string) { super(message); }
}
class FormCapabilityFault extends McpFault {
  constructor() { super(400, -32021, "This tool asks for human input and needs form elicitation."); }
}
/** The `model` argument of a tool whose entry takes one. The words are for the agent that fills in the arguments. */
const MODEL_ARGUMENT = { type: "string", pattern: "\\S", description: "Another model for this one run, by its id. Leave it out to run with the agent's own model." };
// The mount's own authorization refusal (see the fetch hook in handleMcp): the caller may not read this operation.
const presetRefused = (error: unknown) => error instanceof McpFault && error.code === -32001;
const PRESET_SEARCH_PATH = "/studio/v1/presets/search";
const invalid = () => new McpFault(400, -32602, "Invalid parameters");
const toolResult = (value: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value ?? null) }], isError });

export const mcpMount: ServeMount = {
  name: "mcp", matches: ({ pathname }) => pathname === "/mcp" || /^\/mcp\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(pathname),
  access: () => "token",
  handle: handleMcp
};

async function handleMcp(c: ServeMountContext): Promise<void> {
  let id: string | number | null = null;
  let toolCall = false;
  const reply = (status: number, value: unknown) => c.sendJson(status, value, false, { ...c.cors });
  const abort = new AbortController();
  let settleLimit: AbortSignal | undefined;
  // Aborts only an in-flight /join, when a tool call waiting for a person is found instead (mcp-tool-review settle).
  let joinStop = new AbortController(), watchSignal: AbortSignal | undefined;
  const settleHooks: SettleHooks = { stopJoin: () => { joinStop.abort(); joinStop = new AbortController(); },
    watchReads: (signal) => { watchSignal = signal; }, fatal: (error) => error instanceof McpFault };
  const disconnected = () => { if (!c.res.writableFinished) abort.abort(); };
  c.res.on("close", disconnected);
  try {
    if (c.method !== "POST") {
      c.req.resume(); c.sendError(405, "method_not_allowed", "Use POST for MCP; no SSE stream is offered.", { ...c.cors, allow: "POST" }); return;
    }
    if (c.req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new McpFault(415, -32600, "Expected application/json");
    if (c.req.headers.accept !== undefined && !c.req.headers.accept.split(",").some((part) => ["application/json", "*/*"].includes(part.split(";")[0]!.trim()))) {
      throw new McpFault(406, -32600, "Expected an Accept header permitting application/json");
    }
    const version = c.req.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !VERSIONS.has(version) && version !== APPROVAL_VERSION)) throw new McpFault(400, -32600, "Unsupported MCP protocol version");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > LIMIT) throw new McpFault(413, -32600, "Request exceeds 1 MiB");
      chunks.push(Buffer.from(chunk));
    }
    let request: unknown;
    try { request = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new McpFault(400, -32700, "Invalid JSON"); }
    // MCP servers come from the agent spec or server code: no part of a request may add them.
    if (carriesMcpServers(request)) throw new McpFault(400, -32602, STUDIO_MCP_SERVERS_REFUSAL);
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      ("id" in request && typeof request.id !== "string" && !(typeof request.id === "number" && Number.isFinite(request.id)))) {
      throw new McpFault(400, -32600, "Invalid JSON-RPC request; batches are not supported");
    }
    if (!("id" in request)) { c.res.writeHead(202, { ...c.cors, "cache-control": "no-store" }); c.res.end(); return; }
    id = request.id as string | number;
    const params = request.params ?? {};
    if (!object(params)) throw invalid();
    const modern = version === APPROVAL_VERSION, meta = Object.hasOwn(params, "_meta") && object(params._meta) ? params._meta : undefined;
    let formCapable = false;
    // A body revision also signals modern list intent; never fall back to legacy when its header is missing.
    const listMeta = Object.hasOwn(params, "_meta") ? params._meta : undefined;
    const listVersion = object(listMeta) && Object.hasOwn(listMeta, "io.modelcontextprotocol/protocolVersion")
      ? listMeta["io.modelcontextprotocol/protocolVersion"] : undefined;
    const listMethod = Object.hasOwn(request, "method") ? request.method : undefined;
    const modernList = listMethod === "tools/list" && (modern || listVersion === APPROVAL_VERSION);
    const unsupported = listMethod === "resources/list" || listMethod === "resources/read" ||
      listMethod === "prompts/list" || listMethod === "prompts/get";
    const modernUnsupported = unsupported && (modern || listVersion === APPROVAL_VERSION);
    if (modernList || modernUnsupported) {
      if (!modern || c.req.headers["mcp-method"] !== listMethod ||
        (typeof listVersion === "string" && listVersion !== version)) {
        throw new McpFault(400, -32020, "Invalid MCP request headers");
      }
      const capabilities = object(listMeta) && Object.hasOwn(listMeta, "io.modelcontextprotocol/clientCapabilities")
        ? listMeta["io.modelcontextprotocol/clientCapabilities"] : undefined;
      // Neither listing nor unsupported methods require elicitation support or clientInfo.
      if (listVersion !== APPROVAL_VERSION || !object(capabilities)) throw invalid();
      if (modernUnsupported) {
        const nameKey = listMethod === "resources/read" ? "uri" : listMethod === "prompts/get" ? "name" : undefined;
        if (nameKey) {
          const name = Object.hasOwn(params, nameKey) ? params[nameKey] : undefined;
          if (typeof name !== "string") throw invalid();
          let header = Object.hasOwn(c.req.headers, "mcp-name") ? c.req.headers["mcp-name"] : undefined;
          if (typeof header !== "string") throw new McpFault(400, -32020, "Invalid MCP request headers");
          // Decode the exact sentinel once; literal sentinel-looking names must themselves be encoded.
          if (header.startsWith("=?base64?") && header.endsWith("?=")) {
            const payload = header.slice(9, -2), bytes = Buffer.from(payload, "base64");
            const decoded = bytes.toString("utf8");
            if (bytes.toString("base64") !== payload || !Buffer.from(decoded, "utf8").equals(bytes)) {
              throw new McpFault(400, -32020, "Invalid MCP request headers");
            }
            header = decoded;
          }
          if (header !== name) throw new McpFault(400, -32020, "Invalid MCP request headers");
        }
        // No served resource/prompt declarations: reject before even constructing an upstream client.
        throw new McpFault(404, -32601, "Method not found");
      }
    } else if (modern || meta?.["io.modelcontextprotocol/protocolVersion"] === APPROVAL_VERSION ||
      (request.method === "initialize" && params.protocolVersion === APPROVAL_VERSION)) {
      const capabilities = meta && Object.hasOwn(meta, "io.modelcontextprotocol/clientCapabilities")
        ? meta["io.modelcontextprotocol/clientCapabilities"] : undefined;
      const elicitation = object(capabilities) && Object.hasOwn(capabilities, "elicitation") ? capabilities.elicitation : undefined;
      // MCP: an empty elicitation declaration means form support; only own properties count, and URL-only does not.
      formCapable = object(elicitation) && (Object.keys(elicitation).length === 0 ||
        (Object.hasOwn(elicitation, "form") && object(elicitation.form)));
      // Absence and well-formed URL-only support are admissible, not malformed declarations.
      const validElicitation = object(elicitation) &&
        (formCapable || (Object.hasOwn(elicitation, "url") && object(elicitation.url))) &&
        (!Object.hasOwn(elicitation, "form") || object(elicitation.form)) &&
        (!Object.hasOwn(elicitation, "url") || object(elicitation.url));
      if (!modern || request.method !== "tools/call" || !meta ||
        !Object.hasOwn(meta, "io.modelcontextprotocol/protocolVersion") || meta["io.modelcontextprotocol/protocolVersion"] !== APPROVAL_VERSION ||
        !object(capabilities) || (Object.hasOwn(capabilities, "elicitation") && !validElicitation) ||
        c.req.headers["mcp-method"] !== request.method ||
        c.req.headers["mcp-name"] !== params.name) throw new McpFault(400, -32600, "Unsupported MCP request metadata");
    }
    let approval: ReturnType<typeof approvalAdapter> | undefined;
    if (modern && request.method === "tools/call") settleLimit = AbortSignal.any([abort.signal, AbortSignal.timeout(MCP_TOOL_SETTLE_MS)]);
    const client = new StudioClient({
      baseUrl: `http://${c.upstream.host.includes(":") ? `[${c.upstream.host}]` : c.upstream.host}:${c.upstream.port}`, token: c.upstream.token,
      fetch: async (url, init) => {
        const method = init?.method ?? "GET";
        const pathname = new URL(String(url)).pathname, joining = pathname.endsWith("/join") ? joinStop.signal : undefined;
        const watch = joining ? undefined : watchSignal;
        // A policy filter scopes presets and runs: it rides to Studio as the front's own header, as on a proxied route, never dropped.
        const decided = c.authorizeScoped === undefined ? { refused: await c.authorize(method, pathname), scope: undefined } : await c.authorizeScoped(method, pathname);
        const refused = decided.refused;
        watch?.throwIfAborted();
        if (settleLimit?.aborted) throw invalidState();
        if (refused !== undefined) throw new McpFault(refused, -32001, "Operation not permitted");
        // The preset list is a read sent as a POST: a catalog read still works while draining.
        if (method === "POST" && pathname !== PRESET_SEARCH_PATH && c.draining()) throw new McpFault(503, -32002, "Server is draining; no new runs");
        // Lifetime may end while the asynchronous resume authorization above is pending.
        if (method === "POST") approval?.beforeWrite();
        const headers = new Headers(init?.headers), actor = receiptActor(Object.hasOwn(c, "principal") ? c.principal : undefined);
        headers.delete("x-omega-actor");
        headers.delete("x-omega-thread-scope");
        headers.delete("x-omega-project-scope");
        headers.delete(ASK_PRINCIPAL_HEADER);
        const askPrincipal = serveAskPrincipals.get(c.req);
        if (askPrincipal !== undefined) headers.set(ASK_PRINCIPAL_HEADER, askPrincipal);
        for (const [name, value] of Object.entries(runCallerHeader(serveRunCallers.get(c.req)))) headers.set(name, value);
        const decidedScope = Object.hasOwn(decided, "scope") ? decided.scope : undefined;
        if (decidedScope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(decidedScope));
        if (actor !== undefined) headers.set("x-omega-actor", actor);
        // A run this call starts carries the caller's decision on the one assistant it uses (preset-decision.ts).
        await setPresetDecision(headers, Object.hasOwn(c, "presetDecisionFor") ? c.presetDecisionFor : undefined, method, pathname, init?.body);
        forwardTraceContext(headers, c.req.headers);
        return fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60_000), ...(settleLimit ? [settleLimit] : []), ...(joining ? [joining] : []), ...(watch ? [watch] : [])]) });
      }
    });
    const entryId = c.pathname === "/mcp" ? undefined : c.pathname.slice(5);
    // Admission reuses the authorized tools/list catalog read, before any run or continuation work.
    // An entry id keeps the catalog lookup alone; only a preset-shaped id that is no entry is read as a preset.
    let scopedEntries: Awaited<ReturnType<StudioClient["entries"]>>["entries"] | undefined, scopedTarget: AssistantTarget | undefined;
    if (entryId !== undefined) {
      const notFound = new McpFault(404, -32601, "Method not found"), catalog = (await client.entries()).entries;
      const named = catalog.filter((entry) => entry.id === entryId);
      if (named.length > 1 || (named.length === 0 && !isPresetId(entryId))) throw notFound;
      scopedTarget = named.length === 1 ? { kind: "entry", entryId } : await resolvePresetTarget(client, entryId, presetRefused, notFound);
      scopedEntries = catalog.filter((entry) => entry.id === scopedTarget!.entryId);
      if (scopedEntries.length !== 1 || scopedEntries[0]!.status !== "ready") throw notFound;
    }
    let result: unknown;
    switch (request.method) {
      case "initialize":
        if (typeof params.protocolVersion !== "string" || !object(params.capabilities) || !object(params.clientInfo) ||
          typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") throw invalid();
        result = { protocolVersion: VERSIONS.has(params.protocolVersion) ? params.protocolVersion : VERSION,
          capabilities: { tools: {} }, serverInfo: { name: "omega serve", version: "1.0" } };
        break;
      case "ping": result = {}; break;
      case "tools/list": {
        if (params.cursor !== undefined) throw invalid();
        const entries = scopedEntries ?? (await client.entries()).entries;
        if (new Set(entries.map((entry) => entry.id)).size !== entries.length || entries.some((entry) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(entry.id))) throw new Error("Invalid catalog");
        const candidates = entries.map((entry) => ({ name: entry.id, description: entry.description ?? entry.label, entry }));
        // Presets join the catalog after the entry names: an entry wins a name clash, and a preset needs a ready entry.
        const presets = scopedTarget !== undefined ? scopedTarget.kind === "preset" ? [{ id: scopedTarget.presetId, entryId: scopedTarget.entryId,
          name: scopedTarget.name, description: scopedTarget.description }] : [] : await listPresets(client, presetRefused);
        const names = new Set(candidates.map(({ name }) => name));
        // A preset the caller may not read (the one preset read decision) is listed by name only: its description is preset content.
        const readable = Object.hasOwn(c, "presetReadable") ? c.presetReadable : undefined;
        for (const preset of presets) {
          const entry = entries.find((item) => item.id === preset.entryId);
          if (names.has(preset.id) || !isPresetId(preset.id) || !isToolName(preset.id) || entry?.status !== "ready") continue;
          names.add(preset.id);
          const description = readable === undefined || preset.description === null || await readable(preset.id) ? preset.description : null;
          candidates.push({ name: preset.id, description: description ?? preset.name, entry });
        }
        if (scopedTarget?.kind === "preset") candidates.splice(0, candidates.length, ...candidates.filter(({ name }) => name === scopedTarget.presetId));
        const omitted = Symbol("omitted"), schemas = new Map<string, unknown>();
        const schemaOf = async (entry: (typeof entries)[number]) => {
          if (entry.status !== "ready") return {};
          if (schemas.has(entry.id)) return schemas.get(entry.id);
          try { schemas.set(entry.id, (await client.entrySchemas(entry.id)).input?.schema ?? {}); }
          catch (error) {
            // A1-MCP-036: one entry that cannot report its schema is omitted; everything else still fails the catalog.
            if (!(error instanceof StudioClientError && ((error.status === 409 && error.code === "entry_unavailable") ||
              (error.status === 404 && error.code === "entry_not_found")))) throw error;
            if (entryId !== undefined) throw new McpFault(404, -32601, "Method not found");
            process.stderr.write(`omega serve: MCP tools/list omitted entry ${entry.id} (${error.code})\n`);
            schemas.set(entry.id, omitted);
          }
          return schemas.get(entry.id);
        };
        const takers = new Map<string, Promise<boolean>>();
        const modelOf = (entry: (typeof entries)[number]) => {
          if (!takers.has(entry.id)) takers.set(entry.id, takesModel(client, entry));
          return takers.get(entry.id)!;
        };
        const tools = [];
        for (const { name, description, entry } of candidates.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
          const schema = await schemaOf(entry);
          if (schema === omitted) continue;
          // Keep local references rooted in the entry schema, not the MCP argument wrapper.
          const input = object(schema) ? { $id: `urn:omega:entry:${encodeURIComponent(entry.id)}:input`, ...schema } : schema;
          tools.push({ name, description,
            inputSchema: { type: "object", properties: { input, ...(await modelOf(entry) ? { model: MODEL_ARGUMENT } : {}) }, required: ["input"], additionalProperties: false } });
        }
        result = modernList ? { resultType: "complete", tools,
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "omega serve", version: "1.0" } } } : { tools }; break;
      }
      case "tools/call": {
        if (entryId !== undefined && params.name !== entryId) throw invalid();
        toolCall = true;
        const args = Object.hasOwn(params, "arguments") ? params.arguments : undefined;
        if (typeof params.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(params.name) ||
          Object.keys(params).some((key) => !["name", "arguments", "context", "_meta", ...(modern ? ["requestState", "inputResponses"] : [])].includes(key)) || !object(args) ||
          !Object.hasOwn(args, "input") || Object.keys(args).some((key) => !["input", "model"].includes(key)) ||
          (Object.hasOwn(params, "context") && !object(params.context))) throw invalid();
        const model = args.model;
        if (model !== undefined && (typeof model !== "string" || !model.trim())) throw invalid();
        // The input, the caller's context and the answers of a continuation do not name a provider file: it belongs to the provider account.
        if (findProviderFileReference([args.input, params.context, params.inputResponses]) !== undefined) {
          throw new McpFault(400, -32602, PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE);
        }
        if (c.draining()) throw new McpFault(503, -32002, "Server is draining; no new runs");
        approval = modern ? approvalAdapter(c, client, params, formCapable, settleLimit!, settleHooks) : undefined;
        if (approval && ("requestState" in params || "inputResponses" in params)) { result = await approval.resume(); break; }
        let entry: Awaited<ReturnType<StudioClient["entry"]>>, target: AssistantTarget;
        try { entry = await client.entry(params.name); target = { kind: "entry", entryId: entry.id }; }
        catch (error) {
          if (!(error instanceof StudioClientError && error.status === 404 && error.code === "entry_not_found") || !isPresetId(params.name)) throw error;
          target = await resolvePresetTarget(client, params.name, presetRefused, error);
          // A preset whose entry this caller may not read answers as an unknown name: the entry's refusal is masked like the unknown-preset one.
          entry = await client.entry(target.entryId).catch((failure: unknown) => {
            throw (presetRefused(failure) || (failure instanceof StudioClientError && (failure.status === 403 || failure.status === 404))) ? error : failure;
          });
        }
        approval?.bindEntry(entry.id, target);
        if (entry.status !== "ready" || !entry.runnable) { result = toolResult({ status: "unavailable" }, true); break; }
        let runRequest: ReturnType<typeof parseStudioEntryRunRequest>;
        // Explicit application-data namespace: never spread caller context into identity or control metadata.
        try { runRequest = parseStudioEntryRunRequest({ entry: entry.id, input: args.input,
          ...(target.kind === "preset" ? { preset: { id: target.presetId } } : {}),
          ...(Object.hasOwn(params, "context") ? { metadata: { mcpContext: params.context } } : {}) }); }
        catch { throw invalid(); }
        const started = await client.run({ ...runRequest, ...(model === undefined ? {} : { model }) }, { background: true });
        if (approval) {
          const { run, interrupts } = await approval.settle(started.id);
          result = await approval.present(run, interrupts);
        } else {
          const { run, held } = await joinWithinRequest(client, started.id);
          result = held ? waitsInStudio(run) : legacyToolResult(run);
        }
        break;
      }
      default: throw new McpFault(200, -32601, "Method not found");
    }
    reply(200, { jsonrpc: "2.0", id, result });
  } catch (error) {
    c.req.resume();
    if (toolCall && error instanceof StudioClientError &&
      ((error.status === 400 && error.code === "model_unknown") || (error.status === 422 && error.code === "model_unavailable")) &&
      typeof error.details?.model === "string") {
      if (!c.res.destroyed && !c.res.headersSent) reply(200, { jsonrpc: "2.0", id,
        result: toolResult({ code: error.code, model: error.details.model,
          ...(typeof error.details.reason === "string" ? { reason: error.details.reason } : {}) }, true) });
      return;
    }
    // The entry takes no model (its tool does not offer one). The agent reads it and calls again without.
    if (toolCall && error instanceof StudioClientError && error.status === 400 && error.code === "invalid_run" && error.details?.field === "model") {
      if (!c.res.destroyed && !c.res.headersSent) reply(200, { jsonrpc: "2.0", id,
        result: toolResult({ code: error.code, field: "model", message: "This tool takes no model. Call it again without the model argument." }, true) });
      return;
    }
    const fault = settleLimit?.aborted ? invalidState() : error instanceof McpFault ? error : error instanceof StudioClientError && error.status === 404
      ? new McpFault(400, -32602, "Entry or run not found") : new McpFault(502, -32603, "Upstream operation failed");
    // Only the local form fault gets fixed capability data; never serialize upstream error fields.
    if (!c.res.destroyed && !c.res.headersSent) reply(fault.status, { jsonrpc: "2.0", id, error: {
      code: fault.code, message: fault.message,
      ...(fault instanceof FormCapabilityFault ? { data: { requiredCapabilities: { elicitation: { form: {} } } } } : {})
    } });
  } finally { c.res.off("close", disconnected); }
}

const invalidState = () => new McpFault(400, -32602, "Invalid or expired requestState");
const redeployedState = () => new McpFault(400, -32602, "requestState expired by redeploy: this call paused on an earlier revision; call the tool again");
function legacyToolResult(run: StudioRunView) {
  if (run.status === "succeeded") return toolResult(run.output);
  const result = toolResult({ status: run.status }, true);
  // A bare waiting/paused status does not identify human input or a thread failure.
  if (currentApproval(run)) result.content.unshift({ type: "text",
    text: "This tool paused to ask for human input, and this client can't answer it." });
  return result;
}
/** The run is still held by a call that needs approval, and the request cannot wait longer for the decision. */
function waitsInStudio(run: StudioRunView) {
  const result = toolResult({ status: run.status }, true);
  result.content.unshift({ type: "text",
    text: "This needs an approval first. It is waiting in Studio, where someone can still decide. Calling the tool again starts a second run." });
  return result;
}
function currentApproval(run: StudioRunView) {
  const approval = run.approvals?.length === 1 ? run.approvals[0] : undefined;
  const checkpoint = run.checkpoints?.at(-1);
  return run.status === "waiting" && approval && typeof approval.nodeId === "string" && approval.nodeId.trim() &&
    approval.runId === run.id && approval.checkpointId === run.lastCheckpointId && checkpoint?.id === approval.checkpointId &&
    checkpoint.phase === "waiting" && checkpoint.nextNodeIds.length === 1 && checkpoint.nextNodeIds[0] === approval.nodeId ? approval : undefined;
}
/** Fingerprint the exact review snapshot for upstreams that supply only an alias. */
function legacyApprovalDigest(approval: NonNullable<ReturnType<typeof currentApproval>>): string {
  return createHash("sha256").update(canonicalJson({
    id: approval.id, approvalId: approval.approvalId, nodeId: approval.nodeId, input: approval.input
  })).digest("hex");
}
function matchesApproval(run: StudioRunView, saved: McpContinuationBinding) {
  const approval = currentApproval(run);
  if (approval?.checkpointId !== saved.checkpointId) return undefined;
  return (saved.approvalBinding !== undefined ? approval.id === saved.approvalBinding
    : saved.legacyApprovalDigest === legacyApprovalDigest(approval)) ? approval : undefined;
}
type ApprovalAnswer = { action: "accept"; content: JsonObject } | { action: "decline" | "cancel" };
type ApprovalTermination = { status: "declined" | "cancelled"; runId: string };
function parseApprovalAnswer(value: unknown, schema = APPROVAL_SCHEMA): ApprovalAnswer {
  if (!object(value)) throw invalidState();
  const action = Object.hasOwn(value, "action") ? value.action : undefined;
  const keys = Object.keys(value).sort().join(",");
  if ((action === "decline" || action === "cancel") && keys === "action") return { action };
  const content = Object.hasOwn(value, "content") ? value.content : undefined;
  if (action !== "accept" || keys !== "action,content" || !matchesFormContent(content, schema)) throw invalidState();
  return { action, content };
}
// StudioClient types do not validate successful response bodies at runtime.
function runIdentity(value: unknown) {
  if (!object(value)) throw invalidState();
  const id = Object.hasOwn(value, "id") ? value.id : undefined;
  const status = Object.hasOwn(value, "status") ? value.status : undefined;
  if (typeof id !== "string" || typeof status !== "string") throw invalidState();
  return { id, status };
}
function approvalAdapter(c: ServeMountContext, client: StudioClient, params: Record<string, unknown>, formCapable: boolean, signal: AbortSignal,
  hooks: SettleHooks) {
  const settleRun = (runId: string) => settle(client, runId, signal, invalidState, hooks);
  const store = c.mcpContinuation;
  const principal = Object.hasOwn(c, "principal") ? c.principal : undefined;
  if (!store || !principal) throw invalidState();
  // Front authentication snapshots JSON-safe attributes; retain every tenant/identity attribute.
  const scope = { caller: canonicalJson(principal), tool: params.name as string,
    arguments: Object.hasOwn(params, "arguments") ? params.arguments : undefined, context: params.context ?? null };
  const inputRequired = (requestState: string, checkpointId: string, questions?: readonly McpRoundQuestion[]) => ({ resultType: "input_required", requestState,
    inputRequests: Object.fromEntries((questions ?? [{ key: checkpointId, form: undefined }]).map(({ key, form }) => [key, {
      method: "elicitation/create", params: { mode: "form", message: form?.message ?? "Workflow approval is required.",
        requestedSchema: form?.requestedSchema ?? APPROVAL_SCHEMA }
    }])), _meta: { "io.modelcontextprotocol/serverInfo": { name: "omega serve", version: "1.0" } } });
  // The run owner is the tool's entry: the tool itself for an entry tool, the preset's entry for a preset tool.
  // A run of a preset tool also has to be a run of the preset behind the tool now: a preset created again under a deleted id is another one.
  let bound: AssistantTarget | undefined;
  const ownsRun = async (run: StudioRunView) => {
    if (run.entryId === scope.tool) return true;
    const target = bound ??= await resolveTarget(client, scope.tool, presetRefused);
    return run.entryId === target.entryId && (target.kind !== "preset" || ranWithPreset(run as { presetIncarnation?: string; createdAt?: string }, target));
  };
  // Every answer to a run that used a preset is for the preset behind the tool now, whatever the question: the run's recorded preset
  // is checked once it is known to have one (a run of the entry as written costs no extra read).
  const presetCurrent = async (run: StudioRunView) => {
    if (run.preset === undefined && run.presetIncarnation === undefined) return true;
    const target = bound ??= await resolveTarget(client, scope.tool, presetRefused);
    return target.kind !== "preset" || ranWithPreset(run as { presetIncarnation?: string; createdAt?: string }, target);
  };
  const currentRound = async (run: StudioRunView, checkpointId: string, questions: readonly McpRoundQuestion[]) => {
    if (!await ownsRun(run)) return false;
    if (roundId(questions) !== checkpointId) return false;
    // A branch that reaches a question later does not change this round: each asked question must still be pending,
    // unchanged and with every interrupt it answers; new questions are asked in the next round.
    // The cap bounds a round being assembled, not the pending set an issued round is checked against.
    const current = new Map((roundQuestions(run, await pendingInterrupts(client, run), invalidState, Infinity, questions) ?? []).map((item) => [item.key, item]));
    return questions.every((question) => {
      const now = current.get(question.key);
      if (isRelayQuestion(question) && [...current.values()].filter((item) => isRelayQuestion(item) &&
        item.form.interruptId === question.form.interruptId).length !== questions.filter((item) => isRelayQuestion(item) &&
          item.form.interruptId === question.form.interruptId).length) return false;
      return !!now && (isRelayQuestion(now) ? now.relayKey : null) === (isRelayQuestion(question) ? question.relayKey : null) &&
        canonicalJson(now.form) === canonicalJson(question.form) && question.interruptIds.every((id) => now.interruptIds.includes(id));
    });
  };
  const present = async (run: StudioRunView, interrupts?: StudioInterrupt[]): Promise<unknown> => {
    if (!await presetCurrent(run)) throw invalidState();
    const approval = currentApproval(run);
    let questions: McpRoundQuestion[] | undefined;
    try { questions = roundQuestions(run, interrupts, invalidState); }
    catch (error) {
      if (error instanceof RelayFault) return { content: [{ type: "text", text: error.message }], isError: true };
      throw error;
    }
    if (questions && !await ownsRun(run)) throw invalidState();
    if (!questions && run.status !== "waiting" && interrupts?.length === 1 && interrupts[0]?.kind === "tool") throw invalidState();
    if (!approval && !questions) return run.status === "succeeded" ? toolResult(run.output) : toolResult({ status: run.status }, true);
    // Leave unsupported clients paused, without minting recovery state or cancelling/restarting the run.
    if (!formCapable) throw new FormCapabilityFault();
    const checkpointId = approval?.checkpointId ?? roundId(questions!);
    let requestState: string;
    const approvalBinding = !questions && typeof approval?.id === "string" && /^approval:v1:[a-f0-9]{64}$/u.test(approval.id) ? approval.id : undefined;
    try {
      const review = questions ? { questions } : approvalBinding === undefined
        ? { legacyApprovalDigest: legacyApprovalDigest(approval!) } : { approvalBinding };
      requestState = store.mint({ ...scope, runId: run.id, checkpointId, ...review });
    } catch { throw invalidState(); }
    return inputRequired(requestState, checkpointId, questions);
  };
  return { present, settle: settleRun, bindEntry: (_entryId: string, target: AssistantTarget) => { bound = target; },
    beforeWrite: () => {
      if ("requestState" in params || "inputResponses" in params) store.resolve(params.requestState as string, scope);
    },
    resume: async (): Promise<unknown> => {
    let inputFault: McpFault | undefined;
    try {
      const requestState = Object.hasOwn(params, "requestState") ? params.requestState : undefined;
      const responses = Object.hasOwn(params, "inputResponses") ? params.inputResponses : undefined;
      if (typeof requestState !== "string") throw invalidState();
      let binding: McpContinuationBinding;
      try { binding = store.resolve(requestState, scope); }
      catch (error) { if (store.earlier(requestState)) { inputFault = redeployedState(); throw inputFault; } throw error; }
      if (Object.hasOwn(params, "inputResponses") && !object(responses)) { inputFault = invalid(); throw inputFault; }
      const keys = binding.questions?.map(({ key }) => key) ?? [binding.checkpointId];
      if (!formCapable || !object(responses) || keys.some((key) => !Object.hasOwn(responses, key))) {
        const run = await client.getRun(binding.runId), identity = runIdentity(run);
        if (identity.id !== binding.runId || !await presetCurrent(run) || (binding.questions ? !await currentRound(run, binding.checkpointId, binding.questions) :
          !matchesApproval(run, binding))) throw invalidState();
        // Recheck expiry/close after the authorized read, without claiming or minting state.
        store.resolve(requestState, scope);
        if (!formCapable) { inputFault = new FormCapabilityFault(); throw inputFault; }
        return inputRequired(requestState, binding.checkpointId, binding.questions);
      }
      let answers: Array<{ key: string; question: McpRoundQuestion | undefined; answer: ApprovalAnswer; decision: ReturnType<typeof toolDecision> }>;
      try {
        answers = keys.map((key, index) => {
          const question = binding.questions?.[index], answer = parseApprovalAnswer(Object.hasOwn(responses, key) ? responses[key] : undefined, question?.form.requestedSchema);
          const decision = question?.form.toolSchema !== undefined
            ? toolDecision(question.form, answer.action, answer.action === "accept" ? answer.content : undefined) : undefined;
          return { key, question, answer, decision };
        });
      } catch { inputFault = new McpFault(400, -32602, "Form content does not match requestedSchema"); throw inputFault; }
      // Relay negatives are workflow data; an ordinary cancellation still suppresses ALL writes.
      const termination = answers.find(({ question, answer }) => !isRelayQuestion(question) && answer.action === "cancel") ??
        answers.find(({ question, answer }) => !isRelayQuestion(question) && answer.action === "decline" && question?.form.toolSchema === undefined);
      let nodeId = "";
      return await store.attempt(requestState, binding, Object.fromEntries(answers.map(({ key, answer }) => [key, answer])), async (saved, phase) => {
        const run = await client.getRun(saved.runId), identity = runIdentity(run);
        if (identity.id !== saved.runId || identity.status === "cancelled" || !await presetCurrent(run)) return false;
        // Ordinary negative claims stay latched; relay negatives replay as ordinary workflow data.
        if (phase === "replay") return answers.every(({ question, answer }) => isRelayQuestion(question) || answer.action === "accept");
        if (saved.questions) return currentRound(run, saved.checkpointId, saved.questions);
        const approval = matchesApproval(run, saved);
        if (!approval) return false;
        nodeId = approval.nodeId;
        return true;
      }, async (saved) => {
        if (termination) {
          const cancelled = runIdentity(await client.cancel(saved.runId, "interrupt"));
          if (cancelled.id !== saved.runId || cancelled.status !== "cancelled") throw invalidState();
          // Confirm only a validated cancel reply; an error is not reconciled into success.
          const confirmed = runIdentity(await client.getRun(saved.runId));
          if (confirmed.id !== saved.runId || confirmed.status !== "cancelled") throw invalidState();
          const outcome: ApprovalTermination = { status: termination.answer.action === "decline" ? "declined" : "cancelled", runId: saved.runId };
          return { resultType: "complete", ...toolResult(outcome) };
        }
        const relayed = new Set<string>();
        for (const [index, { question, answer, decision }] of answers.entries()) {
          if (isRelayQuestion(question)) {
            const id = question.form.interruptId;
            if (relayed.has(id)) continue;
            const responses = Object.fromEntries(answers.flatMap(({ question: item, answer }) =>
              isRelayQuestion(item) && item.form.interruptId === id ? [[item.relayKey, answer]] : []));
            await resolveInterrupt(client, id, { decision: "answer", answer: { responses } }, { background: true });
            relayed.add(id);
          } else if (decision && question) {
            try { await resolveInterrupt(client, question.form.interruptId, decision, { background: true }); }
            catch (error) {
              // Studio checks these tool refusals before delivery and includes a receipt ID on post-decision errors.
              // An earlier write, a receipt, or any other failure keeps the claim.
              if (index === 0 && error instanceof StudioClientError && error.status === 422 &&
                (error.code === "invalid_decision" || error.code === "invalid_tool_arguments") &&
                (error.details == null || !Object.hasOwn(error.details, "receiptId"))) return MCP_ROUND_NOT_APPLIED;
              throw error;
            }
          } else if (answer.action === "accept") {
            if (question) for (const id of question.interruptIds) await resolveInterrupt(client, id, { decision: "answer",
              answer: question.form.scalar ? answer.content.response! : answer.content }, { background: true });
            // A reject needs a reason (Studio refuses one without): the form asks only approved, so a reject says who rejected.
            else {
              const approved = answer.content.approved === true;
              await client.resume(saved.runId, { checkpointId: saved.checkpointId, ...(saved.approvalBinding !== undefined
                ? { metadata: { workflowApprovals: { [saved.approvalBinding]: approved ? true : { approved: false, reason: MCP_APPROVAL_REJECT_REASON } } } }
                : { approval: approved ? { nodeId, approved } : { nodeId, approved, reason: MCP_APPROVAL_REJECT_REASON } }) }, { background: true });
            }
          } else throw invalidState();
        }
        const { run, interrupts } = await settleRun(saved.runId);
        return present(run, interrupts);
      });
    } catch (error) {
      // Only local pre-claim validation faults escape the sanitized continuation error.
      if (inputFault && error === inputFault) throw inputFault;
      throw invalidState();
    }
  } };
}
