// Typed state on the remote client: `connect<State>(url, { token })` gives thread and run state values, a `values`
// stream frame's state and a remote graph's state the caller's own type. Without a type argument every one of them is
// still a JsonObject, as before. The type-level assertions (`expectTypeOf`) hold only under the type checker; the
// runtime check shows a typed client sends the same requests and returns the same answers as an untyped one. No
// server runs: a fake fetch answers each request.
import type { JsonObject, JsonValue } from "@omega/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { asTool, connect, remoteGraph } from "./index.js";
import type {
  RemoteAgentClient, RemoteEventStream, RemoteGraph, RemoteGraphState, RemoteRunState, RemoteRunStream, RemoteStreamPart,
  RemoteThreadState, RemoteValuesFrame, RemoteValuesPart
} from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };

/** The state a counter graph keeps. A state type is a `type`, not an `interface`: it must be a JsonObject. */
type Counter = { count: number; note?: string };
/** A state whose every field is optional. */
type Draft = { note?: string };

const RUN_STATE = {
  runId: "r1", threadId: "t1", status: "succeeded", checkpointId: "c2", phase: null, superstep: 1,
  values: { count: 2 }, next: [], completed: ["add"], output: { count: 2 }
};

/** A fake agent server: it records each request and answers thread state, run state, a run start and its stream. */
function server() {
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const path = input.slice(BASE.length);
    calls.push(`${method} ${path}`);
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === "/studio/v1/threads/t1/state") return json(200, { threadId: "t1", runId: "r1", state: RUN_STATE });
    if (method === "GET" && path === "/studio/v1/runs/r1/state") return json(200, RUN_STATE);
    if (method === "POST" && path === "/studio/v1/threads/t1/runs") return json(202, { id: "r1", status: "running", threadId: "t1" });
    if (method === "GET" && path === "/studio/v1/runs/r1/stream?streamMode=values") {
      return new Response([
        "id: 1\nevent: values\ndata: {\"mode\":\"values\",\"runId\":\"r1\",\"seq\":1,\"ns\":[],\"data\":{\"checkpointId\":\"c2\",\"superstep\":1,\"values\":{\"count\":2}}}\n\n",
        "event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n"
      ].join(""), SSE);
    }
    return json(404, { error: { code: "not_found", message: "no such route" } });
  };
  return { calls, fetch };
}

/** The part type a stream yields. */
type PartOf<T> = T extends AsyncIterable<infer P> ? P : never;

describe("typed state on the remote client", () => {
  const typed = connect<Counter>(BASE, { token: TOKEN, fetch: server().fetch });
  const plain = connect(BASE, { token: TOKEN, fetch: server().fetch });

  it("types thread state, run state and graph state values with connect<State>()", () => {
    expectTypeOf(typed).toEqualTypeOf<RemoteAgentClient<Counter>>();
    expectTypeOf(typed.threads.state).returns.resolves.toEqualTypeOf<RemoteThreadState<Counter>>();
    expectTypeOf<NonNullable<Awaited<ReturnType<typeof typed.threads.state>>["state"]>["values"]>().toEqualTypeOf<Counter | null>();
    expectTypeOf(typed.runs.state).returns.resolves.toEqualTypeOf<RemoteRunState<Counter>>();
    expectTypeOf<Awaited<ReturnType<typeof typed.runs.state>>["values"]>().toEqualTypeOf<Counter | null>();

    const graph = remoteGraph(typed);
    expectTypeOf(graph).toEqualTypeOf<RemoteGraph<Counter>>();
    expectTypeOf(graph.getState).returns.resolves.toEqualTypeOf<RemoteGraphState<Counter>>();
    expectTypeOf<Awaited<ReturnType<typeof graph.getState>>["values"]>().toEqualTypeOf<Counter | null>();
    expectTypeOf(graph.withConfig).returns.toEqualTypeOf<RemoteGraph<Counter>>();
  });

  it("types a values frame's state on run, join, thread and graph streams", () => {
    expectTypeOf(typed.runs.stream).returns.resolves.toEqualTypeOf<RemoteRunStream<Counter>>();
    expectTypeOf(typed.runs.joinStream).returns.toEqualTypeOf<RemoteEventStream<Counter>>();
    expectTypeOf(typed.threads.stream).returns.toEqualTypeOf<RemoteEventStream<Counter>>();

    type RunPart = PartOf<Awaited<ReturnType<typeof typed.runs.stream>>>;
    expectTypeOf<RunPart>().toEqualTypeOf<RemoteStreamPart<Counter>>();
    expectTypeOf<Extract<RunPart, { event: "values" }>>().toEqualTypeOf<RemoteValuesPart<Counter>>();
    expectTypeOf<Extract<RunPart, { event: "values" }>["data"]>().toEqualTypeOf<RemoteValuesFrame<Counter>>();
    expectTypeOf<Extract<RunPart, { event: "values" }>["data"]["data"]["values"]>().toEqualTypeOf<Counter>();
    expectTypeOf<Extract<PartOf<ReturnType<typeof typed.runs.joinStream>>, { event: "values" }>["data"]["data"]["values"]>().toEqualTypeOf<Counter>();
    expectTypeOf<Extract<PartOf<ReturnType<typeof typed.threads.stream>>, { event: "values" }>["data"]["data"]["values"]>().toEqualTypeOf<Counter>();
    expectTypeOf<Extract<PartOf<ReturnType<ReturnType<typeof remoteGraph<Counter>>["stream"]>>, { event: "values" }>["data"]["data"]["values"]>()
      .toEqualTypeOf<Counter>();
  });

  it("types a values frame for a state whose fields are all optional", () => {
    expectTypeOf<Extract<RemoteStreamPart<Draft>, { event: "values" }>>().toEqualTypeOf<RemoteValuesPart<Draft>>();
    expectTypeOf<RemoteAgentClient<Draft>>().toMatchTypeOf<RemoteAgentClient>();
  });

  it("keeps every type as it was without a type argument", () => {
    expectTypeOf(plain).toEqualTypeOf<RemoteAgentClient>();
    expectTypeOf(plain).toEqualTypeOf<RemoteAgentClient<JsonObject>>();
    expectTypeOf<NonNullable<Awaited<ReturnType<typeof plain.threads.state>>["state"]>["values"]>().toEqualTypeOf<JsonObject | null>();
    expectTypeOf<Awaited<ReturnType<typeof plain.runs.state>>["values"]>().toEqualTypeOf<JsonObject | null>();
    expectTypeOf<RemoteRunState["values"]>().toEqualTypeOf<JsonObject | null>();
    expectTypeOf<RemoteThreadState["state"]>().toEqualTypeOf<RemoteRunState | null>();
    expectTypeOf<RemoteGraphState["values"]>().toEqualTypeOf<JsonObject | null>();
    expectTypeOf<Awaited<ReturnType<ReturnType<typeof remoteGraph>["getState"]>>["values"]>().toEqualTypeOf<JsonObject | null>();

    // A stream part is the same plain part as before: any event name, JSON data.
    expectTypeOf<PartOf<Awaited<ReturnType<typeof plain.runs.stream>>>>().toEqualTypeOf<RemoteStreamPart>();
    expectTypeOf<RemoteStreamPart["event"]>().toEqualTypeOf<string>();
    expectTypeOf<RemoteStreamPart["id"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<RemoteStreamPart["data"]>().toEqualTypeOf<JsonValue>();
  });

  it("takes a typed client wherever an untyped one goes", () => {
    const client: RemoteAgentClient = typed;
    expectTypeOf(typed).toMatchTypeOf<Parameters<typeof asTool>[0]>();
    expectTypeOf(remoteGraph(typed)).toMatchTypeOf<RemoteGraph>();
    expectTypeOf<RemoteStreamPart<Counter>>().toMatchTypeOf<RemoteStreamPart>();
    expectTypeOf<RemoteRunStream<Counter>>().toMatchTypeOf<RemoteRunStream>();

    // For any state type, not only Counter.
    const widenClient = <S extends JsonObject>(typedClient: RemoteAgentClient<S>): RemoteAgentClient => typedClient;
    const widenGraph = <S extends JsonObject>(graph: RemoteGraph<S>): RemoteGraph => graph;
    const widenStream = <S extends JsonObject>(stream: RemoteRunStream<S>): RemoteRunStream => stream;
    expectTypeOf(widenClient(typed)).toEqualTypeOf<RemoteAgentClient>();
    expectTypeOf(widenGraph(remoteGraph(typed))).toEqualTypeOf<RemoteGraph>();
    expectTypeOf(widenStream).returns.toEqualTypeOf<RemoteRunStream>();
    expect(client.url).toBe(BASE);
  });

  it("sends the same requests and returns the same answers with or without a state type", async () => {
    const left = server();
    const right = server();
    const withType = connect<Counter>(BASE, { token: TOKEN, fetch: left.fetch });
    const withoutType = connect(BASE, { token: TOKEN, fetch: right.fetch });

    const typedThread = await withType.threads.state("t1");
    const typedRun = await withType.runs.state("r1");
    const typedStream = await withType.runs.stream({ input: { count: 1 } }, { threadId: "t1", streamMode: "values" });
    const typedParts: RemoteStreamPart<Counter>[] = [];
    for await (const part of typedStream) typedParts.push(part);
    const typedGraph = await remoteGraph(withType).getState({ configurable: { thread_id: "t1" } });

    // Read without a cast.
    const threadCount: number | undefined = typedThread.state?.values?.count;
    const runCount: number | undefined = typedRun.values?.count;
    const graphCount: number | undefined = typedGraph.values?.count;
    expect([threadCount, runCount, graphCount]).toEqual([2, 2, 2]);
    expect(typedParts.map((part) => part.event)).toEqual(["values", "studio.end"]);
    expect(typedParts[0]!.data).toEqual({ mode: "values", runId: "r1", seq: 1, ns: [], data: { checkpointId: "c2", superstep: 1, values: { count: 2 } } });

    const plainThread = await withoutType.threads.state("t1");
    const plainRun = await withoutType.runs.state("r1");
    const plainStream = await withoutType.runs.stream({ input: { count: 1 } }, { threadId: "t1", streamMode: "values" });
    const plainParts: RemoteStreamPart[] = [];
    for await (const part of plainStream) plainParts.push(part);
    const plainGraph = await remoteGraph(withoutType).getState({ configurable: { thread_id: "t1" } });

    expect(typedThread).toEqual(plainThread);
    expect(typedRun).toEqual(plainRun);
    expect(typedStream.run).toEqual(plainStream.run);
    expect(typedParts).toEqual(plainParts);
    expect(typedGraph).toEqual(plainGraph);
    expect(left.calls).toEqual(right.calls);
    expect(left.calls).toEqual([
      "GET /studio/v1/threads/t1/state",
      "GET /studio/v1/runs/r1/state",
      "POST /studio/v1/threads/t1/runs",
      "GET /studio/v1/runs/r1/stream?streamMode=values",
      "GET /studio/v1/threads/t1/state"
    ]);
  });
});
