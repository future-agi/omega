// STUDIO-HOME-agents-retry's action (site-claims-gate-studio-home-words-1102): Home's failed entries read is read
// again in place, busy until it settles, without a worker or key change; each agent's schema read settles as ready or
// failed so the cards still wait for one whole read. A deterministic effect/state driver: no DOM or browser. An agent
// whose file stops loading keeps the label it last had (story/agent-name.ts), kept only from Home's own reads.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioEntrySchemas } from "@omega/studio-protocol/client";

const h = vi.hoisted(() => ({
  cursor: 0, states: [] as unknown[], effects: [] as { deps: readonly unknown[]; cleanup?: (() => void) | undefined }[],
  effectCursor: 0, pending: [] as (() => void)[],
  api: { entries: vi.fn(), entrySchemas: vi.fn() }, connection: { call: vi.fn() },
  store: { project: { threads: {}, runs: {} }, decisions: [], ready: false, version: 0 }
}));
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.states)) h.states[index] = typeof initial === "function" ? initial() : initial;
    return [h.states[index], (value: unknown) => { h.states[index] = typeof value === "function" ? value(h.states[index]) : value; }];
  },
  useMemo: (read: () => unknown) => read(),
  useEffect: (effect: () => (() => void) | void, deps: readonly unknown[]) => {
    const index = h.effectCursor++;
    const old = h.effects[index];
    if (old !== undefined && deps.length === old.deps.length && deps.every((value, at) => Object.is(value, old.deps[at]))) return;
    h.pending.push(() => {
      old?.cleanup?.();
      const cleanup = effect();
      h.effects[index] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
    });
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: h.connection, epoch: 1, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => h.store }));
vi.mock("./first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
const { useHome } = await import("./useHome.js");
const { keptEntryLabel, lookUpEntryLabel } = await import("../story/agent-name.js");
const entry = (id: string) => ({ id, label: id, kind: "workflow", runnable: true, loadError: null } as StudioEntry);
const named = (id: string, label: string) => ({ ...entry(id), label } as StudioEntry);
/** The entry once its file stops loading: omega dev names it by its id and lists its load error. */
const broken = (id: string) => ({
  ...entry(id), status: "error", runnable: false, loadError: { code: "invalid_entry", message: "omega.workflow.json is not valid JSON", hint: null }
} as StudioEntry);
const schema = (id: string) => ({ entryId: id, input: null } as StudioEntrySchemas);
const render = () => {
  h.cursor = 0; h.effectCursor = 0;
  const value = useHome();
  for (const effect of h.pending.splice(0)) effect();
  return value;
};
const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); return render(); };
/** Home mounted again (Back from a workspace): its state starts afresh; what it last read is kept for the page's life. */
const remount = () => {
  for (const effect of h.effects) effect.cleanup?.();
  h.states = []; h.effects = []; h.pending = [];
  return render();
};
const labels = (home: ReturnType<typeof useHome>) => (home.entries.state === "ready" ? home.entries.value.map((item) => item.label) : []);

beforeEach(() => {
  vi.useFakeTimers();
  h.cursor = 0; h.effectCursor = 0; h.states = []; h.effects = []; h.pending = [];
  h.connection = { call: vi.fn((read: (api: typeof h.api) => unknown) => read(h.api)) };
  h.api.entries.mockReset(); h.api.entrySchemas.mockReset();
});
afterEach(() => { for (const effect of h.effects) effect.cleanup?.(); vi.useRealTimers(); });

describe("STUDIO-HOME-agents-retry", () => {
  it("reads a failed entries list again in place, retrying until that read settles", async () => {
    h.api.entries.mockRejectedValueOnce(new Error("HTTP 500")).mockResolvedValueOnce({ entries: [entry("support")] });
    h.api.entrySchemas.mockResolvedValue(schema("support"));
    render();
    const failed = await settle();
    expect(failed.entries).toEqual({ state: "failed", message: "HTTP 500" });
    expect(failed.retrying).toBe(false);
    failed.retryEntries();
    expect(render().retrying).toBe(true);
    expect(h.api.entries).toHaveBeenCalledTimes(2);
    await settle();
    const recovered = await settle();
    expect(recovered.retrying).toBe(false);
    expect(recovered.entries.state).toBe("ready");
    expect(recovered.lists.agents.map((agent) => agent.id)).toEqual(["support"]);
    expect(recovered.schemaStates.get("support")).toEqual({ state: "ready", value: schema("support") });
  });

  it("records each agent's schema read as ready or failed within the one read", async () => {
    h.api.entries.mockResolvedValue({ entries: [entry("support"), entry("broken")] });
    h.api.entrySchemas.mockImplementation((id: string) => id === "broken" ? Promise.reject(new Error("HTTP 500 schema")) : Promise.resolve(schema(id)));
    render();
    await settle();
    const home = await settle();
    expect(home.entries.state).toBe("ready");
    expect(home.schemaStates.get("support")).toEqual({ state: "ready", value: schema("support") });
    expect(home.schemaStates.get("broken")).toEqual({ state: "failed", message: "HTTP 500 schema" });
    expect(home.schemas.has("broken")).toBe(false);
    expect(home.retrying).toBe(false);
  });
});

describe("a broken entry keeps its last good label on Home", () => {
  it("keeps a broken agent's last good label in Needs attention after Home reads it again", async () => {
    h.api.entries.mockResolvedValueOnce({ entries: [named("weekly", "Weekly summary")] }).mockResolvedValueOnce({ entries: [broken("weekly")] });
    h.api.entrySchemas.mockResolvedValue(schema("weekly"));
    render();
    await settle();
    const good = await settle();
    expect(labels(good)).toEqual(["Weekly summary"]);
    expect(good.lists.agents.map((agent) => agent.label)).toEqual(["Weekly summary"]);
    // Its file stops loading: omega dev now lists it as "weekly", with its load error.
    good.retryEntries();
    render();
    await settle();
    const after = await settle();
    expect(h.api.entries).toHaveBeenCalledTimes(2);
    expect(after.entries.state === "ready" && after.entries.value.map((item) => [item.id, item.label, item.loadError !== null])).toEqual([["weekly", "Weekly summary", true]]);
    expect(after.lists.agents).toEqual([]);
    expect(after.lists.attention.map((item) => [item.entryId, item.label])).toEqual([["weekly", "Weekly summary"]]);
  });

  it("Home's snapshot never overwrites a newer kept label", async () => {
    h.api.entries.mockResolvedValueOnce({ entries: [named("weekly", "Weekly summary")] }).mockResolvedValueOnce({ entries: [broken("weekly")] });
    h.api.entrySchemas.mockResolvedValue(schema("weekly"));
    render();
    await settle();
    expect(labels(await settle())).toEqual(["Weekly summary"]);
    // In the workspace the agent is renamed (a good save): the workspace's read keeps the new label.
    expect(keptEntryLabel(h.connection, 1, "weekly", named("weekly", "Weekly digest"))).toBe("Weekly digest");
    // Then its file breaks and the page goes back to Home, which shows what it last read while it reads afresh: that
    // snapshot is older than the workspace's read, so it is named by the newer label and keeps nothing of its own.
    const snapshot = remount();
    expect(labels(snapshot)).toEqual(["Weekly digest"]);
    expect(snapshot.lists.agents.map((agent) => agent.label)).toEqual(["Weekly digest"]);
    expect(lookUpEntryLabel(h.connection, 1, "weekly", broken("weekly"))).toBe("Weekly digest");
    // Home's own read lands (the file does not load): still the newer label, never the one from two saves ago.
    await settle();
    const fresh = await settle();
    expect(h.api.entries).toHaveBeenCalledTimes(2);
    expect(labels(fresh)).toEqual(["Weekly digest"]);
    expect(fresh.lists.attention.map((item) => item.label)).toEqual(["Weekly digest"]);
  });
});
