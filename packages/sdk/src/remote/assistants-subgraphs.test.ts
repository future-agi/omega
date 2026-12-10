// Deterministic protocol fixtures; no live-provider or external benchmark evidence.
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { RemoteAssistantSubgraph, RemoteAssistantSubgraphs, RemoteAssistantSubgraphsOptions } from "../index.js";
import {
  connect, RemoteAgentError, type RemoteAgentClient, type RemoteGraphDocument,
  type RemoteGraphNode, type RemoteGraphEdge, type RemoteGraphSubgraph
} from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ASSISTANT = { id: "as 1/a", entryId: "support", name: "Support", versions: [] };

// Additive local surface keeps this test compilable before the public method exists.
interface SubgraphOptions { namespace?: string; recurse?: boolean; signal?: AbortSignal }
type SubgraphResult = Record<string, RemoteGraphSubgraph & {
  readonly nodes: readonly RemoteGraphNode[];
  readonly edges: readonly RemoteGraphEdge[];
}>;
interface AssistantSubgraphReads {
  getSubgraphs(assistantId: string, options?: SubgraphOptions): Promise<SubgraphResult>;
}
const reads = (client: RemoteAgentClient) => client.assistants as typeof client.assistants & AssistantSubgraphReads;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function recorder(answer: (index: number) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return answer(calls.length - 1);
  };
  return { calls, fetch };
}
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}
function descriptor(id: string, expanded: boolean, mode: "workflow" | "map" = "workflow"): RemoteGraphSubgraph {
  return {
    workflowId: `${id}-workflow`, name: `${id} graph`, mode, expanded,
    nodeCount: 2, edgeCount: 1, totalNodeCount: 4,
    entryNodeIds: [`${id}:start`], outputNodeId: `${id}:end`
  };
}
function node(id: string, parentId: string | null, subgraph: RemoteGraphSubgraph | null = null): RemoteGraphNode {
  return {
    id, localId: id.split(":").at(-1)!, parentId, depth: id.split(":").length - 1,
    kind: subgraph === null ? "tool" : subgraph.mode, label: null, description: null,
    config: null, fingerprint: "sha256:fixture", subgraph
  };
}
function edge(id: string, parentId: string | null, source: string, target: string): RemoteGraphEdge {
  return { id, localId: id.split(":").at(-1)!, parentId, source, target, kind: "next", label: null, condition: null, config: null };
}
const ROOT = descriptor("research", true);
const COLLAPSED = descriptor("research:map", false, "map");
const EXPANDED = { ...COLLAPSED, expanded: true };
const OTHER = descriptor("research-other", true);
const SHALLOW: RemoteGraphDocument = {
  protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: "support",
  name: "Support", fingerprint: "sha256:fixture", entryNodeIds: ["research"], outputNodeId: null,
  xray: { requested: 1, available: 3 },
  nodes: [node("research", null, ROOT), node("research:start", "research"),
    node("research:map", "research", COLLAPSED), node("research-other", null, OTHER),
    node("research-other:start", "research-other"), node("plain", null)],
  edges: [edge("top", null, "research", "research-other"),
    edge("research:next", "research", "research:start", "research:map"),
    edge("research-other:next", "research-other", "research-other:start", "research-other:end")],
  issues: []
};
const FULL: RemoteGraphDocument = {
  ...SHALLOW, xray: { requested: 3, available: 99 },
  nodes: [...SHALLOW.nodes.filter(({ id }) => id !== "research:map"), node("research:map", "research", EXPANDED),
    node("research:map:start", "research:map"),
    node("research:map:inner", "research:map", descriptor("research:map:inner", true)),
    node("research:map:inner:start", "research:map:inner")],
  edges: [...SHALLOW.edges, edge("research:map:next", "research:map", "research:map:start", "research:map:inner"),
    edge("research:map:inner:next", "research:map:inner", "research:map:inner:start", "research:map:inner:end")]
};
const SHALLOW_RESULT = {
  research: { ...ROOT, nodes: [SHALLOW.nodes[1], SHALLOW.nodes[2]], edges: [SHALLOW.edges[1]] },
  "research:map": { ...COLLAPSED, nodes: [], edges: [] },
  "research-other": { ...OTHER, nodes: [SHALLOW.nodes[4]], edges: [SHALLOW.edges[2]] }
};
const deployment = (first: unknown = SHALLOW, expanded: unknown = FULL) =>
  recorder((index) => json(index === 0 ? ASSISTANT : index === 1 ? first : expanded));
const call = (fetch: ReturnType<typeof recorder>["fetch"], options?: SubgraphOptions, id = ASSISTANT.id) =>
  reads(connect(BASE, { token: TOKEN, fetch })).getSubgraphs(id, options);
const paths = (depths: readonly number[], entryId = "support") => [
  `${BASE}/studio/v1/presets/as%201%2Fa`, ...depths.map((depth) => `${BASE}/studio/v1/entries/${entryId}/graph?xray=${depth}`)
];

describe("assistants.getSubgraphs", () => {
  it("exposes public result types that retain empty descriptors without promising absent fields", async () => {
    const options: RemoteAssistantSubgraphsOptions = { namespace: "empty-descriptor" };
    const empty: RemoteAssistantSubgraph = { nodes: [], edges: [] };
    const { fetch } = deployment({ ...SHALLOW, nodes: [{ ...node("empty-descriptor", null), subgraph: {} }], edges: [] });
    const result: RemoteAssistantSubgraphs = await connect(BASE, { token: TOKEN, fetch }).assistants.getSubgraphs(ASSISTANT.id, options);
    expect(result).toEqual({ "empty-descriptor": empty });
    expectTypeOf(result["empty-descriptor"]!.workflowId).toEqualTypeOf<string | undefined>();
  });

  it("resolves the preset then requests xray=1 and flattens every visible descriptor, including collapsed ones", async () => {
    const { calls, fetch } = deployment();
    expect(await call(fetch)).toEqual(SHALLOW_RESULT);
    expect(calls.map(({ url }) => url)).toEqual(paths([1]));
    for (const { url, init } of calls) {
      expect([init?.method, init?.body]).toEqual(["GET", undefined]);
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("manual");
      expect(url).not.toContain(TOKEN);
    }
  });

  it("encodes the resolved entry as a single path segment on both graph reads", async () => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? { ...ASSISTANT, entryId: "entry /?x#" } : SHALLOW));
    await call(fetch, { recurse: true });
    expect(calls.map(({ url }) => url)).toEqual(paths([1, 3], "entry%20%2F%3Fx%23"));
  });

  it("recurse reads available depth exactly once and uses only the final document", async () => {
    const first = { ...SHALLOW, nodes: [...SHALLOW.nodes, node("first-only", null, descriptor("first-only", false))] };
    const { calls, fetch } = deployment(first);
    const result = await call(fetch, { recurse: true });
    expect(calls.map(({ url }) => url)).toEqual(paths([1, 3]));
    expect(Object.keys(result).sort()).toEqual(["research", "research-other", "research:map", "research:map:inner"].sort());
    expect(result["research:map"]).toEqual({ ...EXPANDED, nodes: [FULL.nodes[6], FULL.nodes[7]], edges: [FULL.edges[3]] });
    expect(result["research:map:inner"]).toEqual({ ...descriptor("research:map:inner", true), nodes: [FULL.nodes[8]], edges: [FULL.edges[4]] });
    expect(result.research).toEqual({ ...ROOT, nodes: [FULL.nodes[1], FULL.nodes[5]], edges: [FULL.edges[1]] });
  });

  it.each([2, 4, 7])("uses the server's available=%s rather than a fixed recursive depth", async (available) => {
    const { calls, fetch } = deployment({ ...SHALLOW, xray: { requested: 1, available } });
    await call(fetch, { recurse: true });
    expect(calls.map(({ url }) => url)).toEqual(paths([1, available]));
  });

  it.each([0, 1])("recurse does not reread when available=%s", async (available) => {
    const { calls, fetch } = deployment({ ...SHALLOW, xray: { requested: 1, available } });
    expect(await call(fetch, { recurse: true })).toEqual(SHALLOW_RESULT);
    expect(calls.map(({ url }) => url)).toEqual(paths([1]));
  });

  it("returns an empty object when no node has a subgraph", async () => {
    const { fetch } = deployment({ ...SHALLOW, nodes: [node("plain", null)], edges: [] });
    expect(await call(fetch)).toEqual({});
  });

  const namespaces: Array<[string, boolean, string[]]> = [
    ["research", false, ["research"]],
    ["research:map", false, ["research:map"]],
    ["research", true, ["research", "research:map", "research:map:inner"]],
    ["research:map", true, ["research:map", "research:map:inner"]],
    ["research-other", true, ["research-other"]],
    ["researc", true, []], ["missing", false, []], ["missing", true, []],
    ["", false, []], ["", true, []]
  ];
  it.each(namespaces)("filters namespace=%j recurse=%s locally with colon-delimited descendants", async (namespace, recurse, expected) => {
    const { calls, fetch } = deployment();
    expect(Object.keys(await call(fetch, { namespace, recurse })).sort()).toEqual([...expected].sort());
    expect(calls.map(({ url }) => url)).toEqual(paths(recurse ? [1, 3] : [1]));
  });

  it("selects children by parentId, not id prefixes, endpoints or transitive ancestry", async () => {
    const direct = node("unrelated-looking-id", "research");
    const misleading = node("research:looks-direct", "research-other");
    const directEdge = edge("unrelated-looking-edge", "research", "plain", "research-other");
    const misleadingEdge = edge("research:looks-direct", null, "research:start", "research:map");
    const { fetch } = deployment({ ...SHALLOW, nodes: [...SHALLOW.nodes, direct, misleading], edges: [...SHALLOW.edges, directEdge, misleadingEdge] });
    const result = await call(fetch);
    expect(result.research).toEqual({ ...ROOT, nodes: [SHALLOW.nodes[1], SHALLOW.nodes[2], direct], edges: [SHALLOW.edges[1], directEdge] });
    expect(result["research-other"]?.nodes).toEqual([SHALLOW.nodes[4], misleading]);
  });

  it.each([false, true])("passes the identical abort signal to every read (recurse=%s)", async (recurse) => {
    const { calls, fetch } = deployment();
    const signal = new AbortController().signal;
    await call(fetch, { recurse, signal });
    expect(calls).toHaveLength(recurse ? 3 : 2);
    for (const { init } of calls) expect(init?.signal).toBe(signal);
  });
});

describe("assistants.getSubgraphs validation", () => {
  it("refuses empty and non-string assistant ids before requests", async () => {
    for (const id of ["", null, undefined, 1, false, {}, []]) {
      const { calls, fetch } = deployment();
      const client = reads(connect(BASE, { token: TOKEN, fetch }));
      const error = await refusal(client.getSubgraphs(id as string));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(calls).toHaveLength(0);
    }
  });

  const invalidOptions: Array<[string, unknown]> = [
    ...[null, false, 1, "options", []].map((value): [string, unknown] => [JSON.stringify(value), value]),
    ...[null, 1, "true", [], {}].map((recurse): [string, unknown] => [`recurse=${JSON.stringify(recurse)}`, { recurse }]),
    ...[null, 1, false, [], {}].map((namespace): [string, unknown] => [`namespace=${JSON.stringify(namespace)}`, { namespace }]),
    ...["xray", "entryId", "unknown", "constructor", "__proto__"].map((key): [string, unknown] => [`unknown ${key}`, { [key]: true }])
  ];
  it.each(invalidOptions)("refuses options %s before resolving the assistant", async (_name, options) => {
    const { calls, fetch } = deployment();
    const error = await refusal(call(fetch, options as SubgraphOptions));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(calls).toHaveLength(0);
  });

  it("accepts explicitly undefined optional fields", async () => {
    const { calls, fetch } = deployment();
    expect(await call(fetch, { namespace: undefined, recurse: undefined, signal: undefined } as never)).toEqual(SHALLOW_RESULT);
    expect(calls).toHaveLength(2);
  });

  it("refuses malformed own entryId after only the preset read", async () => {
    for (const answer of [null, [], "support", {}, { entry_id: "support" }, ...[null, 1, false, [], {}, ""].map((entryId) => ({ entryId }))]) {
      const { calls, fetch } = recorder(() => json(answer));
      const error = await refusal(call(fetch));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_response", undefined]);
      expect(calls).toHaveLength(1);
    }
  });
});

describe("assistants.getSubgraphs own-field safety", () => {
  it.each(["namespace", "recurse", "signal", "unknown"])("ignores inherited option %s without invoking its getter", async (field) => {
    const inherited = vi.fn(() => { throw new Error("inherited option read"); });
    const options = Object.create(Object.defineProperty({}, field, { get: inherited }));
    const { calls, fetch } = deployment();
    expect(await call(fetch, options)).toEqual(SHALLOW_RESULT);
    expect(inherited).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    for (const { init } of calls) expect(init?.signal).toBeUndefined();
  });

  it("never obtains entryId from an inherited getter", async () => {
    const inherited = vi.fn(() => "support");
    const answer = Object.create(Object.defineProperty({}, "entryId", { get: inherited }));
    const { calls, fetch } = deployment();
    const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(answer);
    try {
      const error = await refusal(call(fetch));
      expect([error.status, error.code]).toEqual([null, "invalid_response"]);
      expect(inherited).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
    } finally { parse.mockRestore(); }
  });

  it.each(["xray", "available", "nodes", "edges", "id", "parentId", "edge parentId", "subgraph"])(
    "does not use inherited graph field %s", async (field) => {
      const inherited = vi.fn(() => { throw new Error("inherited graph field read"); });
      const withoutOwn = (value: object, key: string) => Object.assign(
        Object.create(Object.defineProperty({}, key, { get: inherited })),
        Object.fromEntries(Object.entries(value).filter(([name]) => name !== key))
      );
      let document: unknown = SHALLOW;
      let expected: unknown = SHALLOW_RESULT;
      switch (field) {
        case "xray": document = withoutOwn(SHALLOW, "xray"); break;
        case "available": document = { ...SHALLOW, xray: withoutOwn(SHALLOW.xray, "available") }; break;
        case "nodes": document = withoutOwn(SHALLOW, "nodes"); expected = {}; break;
        case "edges": document = withoutOwn(SHALLOW, "edges"); expected = {
          ...SHALLOW_RESULT, research: { ...SHALLOW_RESULT.research, edges: [] },
          "research-other": { ...SHALLOW_RESULT["research-other"], edges: [] }
        }; break;
        case "id":
        case "subgraph": document = { ...SHALLOW, nodes: [...SHALLOW.nodes, withoutOwn(node("inherited", null, ROOT), field)] }; break;
        case "parentId": document = { ...SHALLOW, nodes: [...SHALLOW.nodes, withoutOwn(node("research:inherited", "research"), "parentId")] }; break;
        case "edge parentId": document = { ...SHALLOW, edges: [...SHALLOW.edges, withoutOwn(edge("research:inherited", "research", "research:start", "research:map"), "parentId")] }; break;
      }
      const { calls, fetch } = deployment();
      const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(ASSISTANT).mockReturnValueOnce(document);
      try {
        let result: unknown;
        let caught: unknown;
        try { result = await call(fetch, { recurse: field === "xray" || field === "available" }); } catch (error) { caught = error; }
        expect(inherited).not.toHaveBeenCalled();
        // Missing required own fields may be rejected, never supplied by a prototype.
        if (caught !== undefined) {
          expect(caught).toBeInstanceOf(RemoteAgentError);
          expect((caught as RemoteAgentError).code).toBe("invalid_response");
        } else expect(result).toEqual(expected);
        expect(calls).toHaveLength(2);
      } finally { parse.mockRestore(); }
    }
  );

  it("flattens only own descriptor fields and retains own extension data", async () => {
    const inherited = vi.fn(() => "not-own");
    const subgraph = Object.assign(Object.create(Object.defineProperty({}, "inherited", { enumerable: true, get: inherited })),
      ROOT, { extension: { keep: [null, false] }, nodes: ["not child nodes"], edges: ["not child edges"] });
    const document = { ...SHALLOW, nodes: [node("research", null, subgraph), SHALLOW.nodes[1]], edges: [] };
    const { fetch } = deployment();
    const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(ASSISTANT).mockReturnValueOnce(document);
    try {
      expect(await call(fetch)).toEqual({ research: { ...ROOT, extension: { keep: [null, false] }, nodes: [SHALLOW.nodes[1]], edges: [] } });
      expect(inherited).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); }
  });

  it.each([false, true])("keeps __proto__, constructor and toString as own result keys (recurse=%s)", async (recurse) => {
    const ids = ["__proto__", "__proto__:child", "constructor", "toString"];
    const document = { ...SHALLOW, xray: { requested: 1, available: 1 },
      nodes: ids.map((id) => node(id, null, descriptor(id, false))), edges: [] };
    const { fetch } = deployment(document);
    const result = await call(fetch, { recurse });
    expect(Object.keys(result).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(Object.hasOwn(result, id)).toBe(true);
      expect(result[id]).toEqual({ ...descriptor(id, false), nodes: [], edges: [] });
    }
    expect(Object.getPrototypeOf(result) === null || Object.getPrototypeOf(result) === Object.prototype).toBe(true);
    const scoped = deployment(document);
    expect(Object.keys(await call(scoped.fetch, { namespace: "__proto__", recurse })).sort())
      .toEqual(recurse ? ["__proto__", "__proto__:child"] : ["__proto__"]);
  });
});

describe("assistants.getSubgraphs errors without retries", () => {
  for (const stage of [0, 1, 2]) {
    const before = (index: number) => json(index === 0 ? ASSISTANT : SHALLOW);
    it(`preserves server status, code and details at request ${stage + 1}`, async () => {
      for (const status of [401, 403, 404, 409, 503]) {
        const wire = { code: "read_refused", message: "Cannot read this resource.", details: { reason: "unavailable", nested: [1, null] } };
        const { calls, fetch } = recorder((index) => index < stage ? before(index) : json({ error: wire }, status));
        const error = await refusal(call(fetch, { recurse: true }));
        expect([error.status, error.code, error.details]).toEqual([status, wire.code, wire.details]);
        expect(error.message).toContain(status === 401 ? "Pass the bearer token" : wire.message);
        expect(calls).toHaveLength(stage + 1);
      }
    });

    it(`does not retry network or proxy failures at request ${stage + 1}`, async () => {
      for (const network of [false, true]) {
        const { calls, fetch } = recorder((index) => {
          if (index < stage) return before(index);
          if (network) throw new TypeError("fetch failed");
          return new Response("Service unavailable", { status: 503 });
        });
        const error = await refusal(call(fetch, { recurse: true }));
        expect([error.status, error.code]).toEqual(network ? [null, "network_error"] : [503, "http_503"]);
        expect(calls).toHaveLength(stage + 1);
      }
    });

    it(`preserves invalid JSON handling at request ${stage + 1}`, async () => {
      const { calls, fetch } = recorder((index) => index < stage ? before(index) : new Response("not JSON", { status: 200 }));
      const error = await refusal(call(fetch, { recurse: true }));
      expect([error.status, error.code]).toEqual([200, "invalid_response"]);
      expect(calls).toHaveLength(stage + 1);
    });
  }
});
