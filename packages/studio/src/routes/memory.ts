import { StudioProtocolError, type StudioMemoryRecord, type StudioMemorySearchMode } from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import { listFixtureMemory, MEMORY_UNAVAILABLE, type StudioRunMemorySearch } from "../runs/memory.js";
import { readRunView } from "../threads/run-views.js";
import type { StudioRoute } from "./route.js";
import { runIdOf } from "./runs.js";
import { runMemoryStore } from "./memory-store.js";
import { bridgeStoreReader } from "./memory-store-read.js";
import { withAgentScopeRecords, workflowAgentIds } from "../runs/memory-agents.js";

const MEMORY_QUERY_PARAMS = new Set(["q", "mode", "scope"]);
const MEMORY_SEARCH_MODES: readonly StudioMemorySearchMode[] = ["semantic", "lexical"];
const MEMORY_SCOPES: readonly StudioMemoryRecord["scope"][] = ["global", "org", "workspace", "agent", "user", "session"];
const MAX_MEMORY_QUERY_LENGTH = 500;

function parseMemorySearchQuery(params: URLSearchParams): StudioRunMemorySearch | undefined {
  const unknown = [...params.keys()].find((name) => !MEMORY_QUERY_PARAMS.has(name));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `run memory takes q, mode and scope, not ${unknown}`, 400, { field: unknown });
  const qs = params.getAll("q");
  if (qs.length > 1 || qs.some((value) => value.length > MAX_MEMORY_QUERY_LENGTH)) {
    throw new StudioProtocolError("invalid_request", `q must be one string of at most ${MAX_MEMORY_QUERY_LENGTH} characters`, 400, { field: "q" });
  }
  const modes = params.getAll("mode");
  if (modes.length > 1 || modes.some((value) => !MEMORY_SEARCH_MODES.includes(value as StudioMemorySearchMode))) {
    throw new StudioProtocolError("invalid_request", "mode must be semantic or lexical", 400, { field: "mode" });
  }
  const scopes = params.getAll("scope");
  if (scopes.length > 1 || scopes.some((value) => !MEMORY_SCOPES.includes(value as StudioMemoryRecord["scope"]))) {
    throw new StudioProtocolError("invalid_request", `scope must be one of ${MEMORY_SCOPES.join(", ")}`, 400, { field: "scope" });
  }
  const q = qs[0];
  const mode = modes[0] as StudioMemorySearchMode | undefined;
  const scope = scopes[0] as StudioMemoryRecord["scope"] | undefined;
  if (q === undefined && mode === undefined && scope === undefined) return undefined;
  return { ...(q === undefined ? {} : { q }), ...(mode === undefined ? {} : { mode }), ...(scope === undefined ? {} : { scope }) };
}

export const memoryRoutes: readonly StudioRoute[] = [{
  method: "GET", path: "/studio/v1/runs/{runId}/memory", group: "api", operationId: "getRunMemory",
  handle: async (context) => {
    const { state, reply } = context;
    const search = parseMemorySearchQuery(context.url.searchParams);
    const run = await readRunView(state, runIdOf(context));
    const entry = run.entryId === null ? undefined : state.entries.get(run.entryId);
    const fixture = entry?.body?.fixture;
    const input = (await runRow(state.devStore.runStore.index, run.id))?.input;
    // A LangGraph bridge entry keeps no Omega memory; its own Store is read through the memory/store routes, which omega
    // serve refuses (the Store is entry-wide, so a run's owner check cannot scope it): there it is not offered.
    if (state.identity.mode !== "serve" && entry?.kind === "bridge" && bridgeStoreReader(state, run.entryId) !== undefined) { reply.json(200, { ...MEMORY_UNAVAILABLE, entryStore: true }); return; }
    if (fixture === undefined || input === undefined || entry?.kind === "omega-agent" || entry?.kind === "bridge") { reply.json(200, MEMORY_UNAVAILABLE); return; }
    // Generations repeat after a host restart; both the host epoch and generation must match the run.
    if (state.dev !== undefined) {
      const recorded = await state.devStore.graphRecords.get(run.id);
      const hostEpoch = Object.hasOwn(state.dev, "hostEpoch") ? state.dev.hostEpoch : undefined;
      if (hostEpoch === undefined || recorded === undefined ||
        (Object.hasOwn(recorded, "hostEpoch") ? recorded.hostEpoch : undefined) !== hostEpoch || recorded.generation !== state.dev.info().generation) {
        reply.json(200, MEMORY_UNAVAILABLE); return;
      }
    }
    const sessionId = (Object.hasOwn(input, "sessionId") ? input.sessionId : undefined) ?? run.threadId;
    const ownerId = Object.hasOwn(input, "userId") ? input.userId : undefined;
    const workspaceId = Object.hasOwn(input, "workspaceId") ? input.workspaceId : undefined;
    const orgId = Object.hasOwn(input, "orgId") ? input.orgId : undefined;
    const agentId = entry?.body?.agent?.id;
    const identity = { ...(sessionId === null ? {} : { sessionId }),
      ...(ownerId === undefined ? {} : { ownerId }), ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(orgId === undefined ? {} : { orgId }) };
    const listed = await listFixtureMemory(fixture, { ...identity, ...(agentId === undefined ? {} : { agentId }) }, search).catch(() => MEMORY_UNAVAILABLE);
    // A workflow entry names no agent of its own: its agent steps' agent-scope writes for this conversation are read per agent.
    const byAgent = agentId !== undefined || !listed.available || entry?.body === undefined ? [] : await Promise.all(workflowAgentIds(entry.body)
      .map((id) => listFixtureMemory(fixture, { ...identity, agentId: id }, search).catch(() => MEMORY_UNAVAILABLE)));
    const result = withAgentScopeRecords(listed, byAgent);
    const writable = result.available ? await runMemoryStore(context) : undefined;
    reply.json(200, result.available && writable !== undefined ? { ...result, writableScopes: writable.writableScopes } : result);
  }
}];
