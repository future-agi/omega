// The two resume switches, allowGraphChange and allowUnfingerprintedCheckpoint, on state writes: the client sends each
// only when it is exactly true, in the options argument and in the single-object form, through threads and remoteGraph.
// A recording fetch pins every request body. No server, model or API runs.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example/team";
const PATH = "/studio/v1/threads/t%201/state";
const VALUES = { answer: "edited" };
const CONFIG = { configurable: { thread_id: "t 1" } };

function recorder() {
  const bodies: unknown[] = [];
  const paths: string[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    paths.push(String(url).slice(BASE.length));
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined);
    return new Response(JSON.stringify({ run: { id: "r2" }, plan: {}, state: { checkpointId: "c9" } }), {
      status: 201, headers: { "content-type": "application/json" }
    });
  };
  return { bodies, paths, client: connect(BASE, { token: "test-token", fetch }) };
}

describe("state writes and the resume switches", () => {
  it("threads.updateState and remoteGraph.updateState send each switch only when it is true, also in the options form", async () => {
    const { client, bodies, paths } = recorder();
    const threads = client.threads as unknown as { updateState: (id: string, values: unknown, options?: unknown) => Promise<unknown> };
    const both = { allowGraphChange: true, allowUnfingerprintedCheckpoint: true };

    // Options argument: both on, each alone, and values that are not exactly true.
    await threads.updateState("t 1", VALUES, both);
    await threads.updateState("t 1", VALUES, { allowGraphChange: true });
    await threads.updateState("t 1", VALUES, { allowUnfingerprintedCheckpoint: true });
    await threads.updateState("t 1", VALUES, { allowGraphChange: false, allowUnfingerprintedCheckpoint: false });
    await threads.updateState("t 1", VALUES, { allowGraphChange: "true", allowUnfingerprintedCheckpoint: 1 });
    // Single-object form: the switches are option keys, so the object is still read as options, not as values.
    await threads.updateState("t 1", { values: VALUES, ...both });
    await threads.updateState("t 1", { values: VALUES, allowGraphChange: false });
    // The graph wrapper takes them as its fourth argument.
    const graph = remoteGraph(client) as unknown as { updateState: (config: unknown, values: unknown, asNode?: string, options?: unknown) => Promise<unknown> };
    await graph.updateState(CONFIG, VALUES, undefined, both);
    await graph.updateState(CONFIG, VALUES, "draft", { allowGraphChange: true });
    await graph.updateState(CONFIG, VALUES, undefined, { allowGraphChange: false, allowUnfingerprintedCheckpoint: "yes" });

    expect(paths.every((path) => path === PATH)).toBe(true);
    expect(bodies).toEqual([
      { values: VALUES, ...both },
      { values: VALUES, allowGraphChange: true },
      { values: VALUES, allowUnfingerprintedCheckpoint: true },
      { values: VALUES },
      { values: VALUES },
      { values: VALUES, ...both },
      { values: VALUES },
      { values: VALUES, ...both },
      { values: VALUES, asNode: "draft", allowGraphChange: true },
      { values: VALUES }
    ]);
  });
});
