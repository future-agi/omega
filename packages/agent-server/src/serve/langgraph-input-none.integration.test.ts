// LangGraph's `input=None` on the LangGraph routes of a real `omega serve` front, Studio and worker that run a Python LangGraph
// project. What each start must answer is what LangGraph's own server answered to the same requests (langgraph-api 0.20.7 with
// langgraph 1.3.6): the graph goes on after a breakpoint, a question comes again, and a thread that never ran is an
// `EmptyInputError`. No model calls. Opt in only on a provisioned runtime (OMEGA_CLOUD_PROCESS_TESTS, and PYTHON naming a Python
// 3.12 venv's bin/python with langgraph); projects stay under .omega.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type AgentServerHandle, startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready)
  console.info(
    "NOT_RUN: input=None through serve requires OMEGA_CLOUD_PROCESS_TESTS, Linux and a Python 3.12 venv with langgraph",
  );

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

class State(TypedDict, total=False):
    steps: Annotated[list[str], operator.add]

def says(name):
    return lambda state: {"steps": [name]}

def ask(state):
    return {"steps": ["got " + str(interrupt("go on?"))]}

def line(*nodes, **options):
    graph, last = StateGraph(State), START
    for name, node in nodes:
        graph.add_node(name, node).add_edge(last, name)
        last = name
    return graph.add_edge(last, END).compile(**options)

stop = line(("a", says("a")), ("b", says("b")), interrupt_before=["b"])
late = line(("a", says("a")), ("b", says("b")), ("ask", ask), interrupt_before=["b"])
question = line(("a", says("a")), ("ask", ask))
free = line(("a", says("a")), ("b", says("b")), ("c", says("c")))
`;

interface Thread {
  /** `runs/wait` with this input (None when it is left out); answers the values. */
  wait(body?: object): Promise<any>;
  /** `runs/stream`: the data of its frames, without the first (metadata) one. */
  stream(body?: object): Promise<Array<[string, any]>>;
  /** `runs`, then the run's join. */
  created(body?: object): Promise<{ id: string; values: any }>;
  /** Each run's word, oldest first. */
  runs(): Promise<string[]>;
  ids(): Promise<string[]>;
  /** The runs of the thread that Studio still shows as waiting. */
  waiting(): Promise<string[]>;
  edit(body: object): Promise<void>;
  joined(id: string): Promise<any>;
}

async function withThreads(
  test: (
    open: (graph: string) => Promise<Thread>,
    stateless: (how: string) => Promise<string>,
  ) => Promise<void>,
): Promise<void> {
  const interpreter = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
  if (!existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg")))
    throw new Error("SETUP_ERROR: PYTHON must name a venv's bin/python");
  const parent = path.join(REPO, ".omega", "input-none");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "project-"));
  let handle: AgentServerHandle | undefined;
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(
        path.delimiter,
      ),
      HOME: root,
      TMPDIR: root,
      LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false",
      LANGCHAIN_TRACING_V2: "false",
    };
    await symlink(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), GRAPH);
    const graphs = Object.fromEntries(
      ["stop", "late", "question", "free"].map((id) => [id, `./graph.py:${id}`]),
    );
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs }));
    await writeFile(
      path.join(root, "omega.studio.json"),
      JSON.stringify({
        entries: [],
        foreignSources: [{ format: "langgraph", path: "./langgraph.json" }],
      }),
    );
    const token = mintServeToken();
    handle = await startAgentServer({
      projectPath: root,
      port: 0,
      token,
      storePath: path.join(root, "serve.sqlite"),
      env,
      workerExecArgv: [],
    });
    const { url } = handle;
    const send = async (method: string, route: string, body?: unknown): Promise<string> => {
      const response = await fetch(url + route, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(60_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      expect(response.status, `${method} ${route}: ${text}`).toBe(200);
      return text;
    };
    const open = async (graph: string): Promise<Thread> => {
      const at = `/threads/${JSON.parse(await send("POST", "/threads", {})).thread_id}`;
      const list = async (): Promise<Array<{ run_id: string; status: string }>> =>
        JSON.parse(await send("GET", `${at}/runs?limit=50`)).reverse();
      const start = (how: string, body: object = {}) =>
        send("POST", `${at}/runs${how}`, { assistant_id: graph, input: null, ...body });
      const joined = async (id: string) => JSON.parse(await send("GET", `${at}/runs/${id}/join`));
      return {
        wait: async (body) => JSON.parse(await start("/wait", body)),
        stream: async (body) =>
          framesOf(await start("/stream", { stream_mode: ["values"], ...body })).slice(1),
        created: async (body) => {
          const id = JSON.parse(await start("", body)).run_id as string;
          return { id, values: await joined(id) };
        },
        runs: async () => (await list()).map((run) => run.status),
        ids: async () => (await list()).map((run) => run.run_id),
        waiting: async () =>
          JSON.parse(await send("GET", `/studio/v1${at}/runs?status=waiting`)).runs.map(
            (run: { id: string }) => run.id,
          ),
        edit: async (body) => void (await send("POST", `${at}/state`, body)),
        joined,
      };
    };
    await test(open, (how) =>
      send("POST", `/runs/${how}`, { assistant_id: "stop", input: null, stream_mode: ["updates"] }),
    );
  } finally {
    try {
      await handle?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

const framesOf = (text: string): Array<[string, any]> =>
  text
    .split("\n\n")
    .filter((block) => /^(?:id: [^\n]*\n)?event: /.test(block))
    .map((block) => [
      /event: ([^\n]*)/.exec(block)![1]!,
      JSON.parse(/data: ([^\n]*)/.exec(block)![1]!),
    ]);
const START = { input: { steps: [] } };
const ASKS = [{ value: "go on?", id: expect.any(String) }];
const EMPTY = { error: "EmptyInputError", message: "Received no input for __start__" };

describe.skipIf(!ready)("input=None on a Python LangGraph thread", () => {
  it("goes on after a breakpoint by wait, create and stream, and no run is left waiting", async () => {
    await withThreads(async (open) => {
      const done = { steps: ["a", "b"] };
      const waits = await open("stop");
      expect(await waits.wait(START)).toEqual({ steps: ["a"] });
      expect(await waits.wait()).toEqual(done);
      // With nothing waiting, the thread's values are the answer.
      expect(await waits.wait()).toEqual(done);
      const creates = await open("stop");
      const first = await creates.created(START);
      expect(await creates.created()).toMatchObject({ values: done });
      const streams = await open("stop");
      await streams.wait(START);
      expect(await streams.stream()).toEqual([
        ["values", { steps: ["a"] }],
        ["values", done],
      ]);
      for (const thread of [creates, streams])
        expect(await thread.runs()).toEqual(["interrupted", "success"]);
      // The first run is over: read again, it answers the thread's values as they are now, as LangGraph's join.
      expect(await creates.joined(first.id)).toEqual(done);
      // Its own stops were its own, and a stop of the new run is the new run's.
      const free = await open("free");
      expect(await free.wait({ ...START, interrupt_before: ["b", "c"] })).toEqual({ steps: ["a"] });
      expect(await free.wait({ interrupt_after: ["b"] })).toEqual({ steps: ["a", "b"] });
      expect(await free.wait()).toEqual({ steps: ["a", "b", "c"] });
      expect(await free.runs()).toEqual(["interrupted", "interrupted", "success"]);
      for (const thread of [waits, creates, streams, free])
        expect(await thread.waiting()).toEqual([]);
    });
  }, 240_000);

  it("gives the same question again, runs nothing, and the waiting run takes the answer", async () => {
    await withThreads(async (open) => {
      const asked = { steps: ["a"], __interrupt__: ASKS };
      const thread = await open("question");
      const first = await thread.wait(START);
      expect(first).toEqual(asked);
      const [id] = await thread.ids();
      expect(await thread.wait()).toEqual(first);
      expect(await thread.wait()).toEqual(first);
      expect(await thread.created()).toEqual({ id, values: first });
      const streamed = await thread.stream();
      expect(streamed.map(([event]) => event)).toEqual(["values", "values"]);
      expect(streamed[0]![1]).toEqual({ steps: ["a"] });
      expect(streamed[1]![1]).toMatchObject({
        steps: ["a"],
        __interrupt__: [{ value: "go on?", id: first.__interrupt__[0].id }],
      });
      expect(await thread.stream({ stream_mode: ["updates"] })).toMatchObject([
        ["updates", { __interrupt__: [{ value: "go on?" }] }],
      ]);
      expect(await thread.ids()).toEqual([id]);
      expect(await thread.waiting()).toEqual([id]);
      expect(await thread.wait({ command: { resume: "yes" } })).toEqual({
        steps: ["a", "got yes"],
      });
      expect(await thread.ids()).toEqual([id]);
      // The next question of the thread, after a run that ended.
      expect(await thread.wait({ input: { steps: ["again"] } })).toMatchObject({
        steps: ["a", "got yes", "again", "a"],
        __interrupt__: ASKS,
      });
      expect(await thread.wait()).toMatchObject({
        steps: ["a", "got yes", "again", "a"],
        __interrupt__: ASKS,
      });
      expect(await thread.runs()).toEqual(["success", "interrupted"]);
      // And one that a breakpoint came before.
      const late = await open("late");
      await late.wait(START);
      for (let i = 0; i < 2; i += 1)
        expect(await late.wait()).toEqual({ steps: ["a", "b"], __interrupt__: ASKS });
      expect(await late.ids()).toHaveLength(2);
      expect((await late.stream({ command: { resume: "yes" } })).at(-1)).toEqual([
        "values",
        { steps: ["a", "b", "got yes"] },
      ]);
    });
  }, 240_000);

  it("goes on with an edit of the state", async () => {
    await withThreads(async (open) => {
      const stopped = await open("stop");
      await stopped.wait(START);
      await stopped.edit({ values: { steps: ["edited"] } });
      expect(await stopped.wait()).toEqual({ steps: ["a", "edited", "b"] });
      const asks = await open("question");
      await asks.wait(START);
      await asks.edit({ values: { steps: ["edited"] }, as_node: "ask" });
      expect(await asks.wait()).toEqual({ steps: ["a", "edited"] });
      for (const thread of [stopped, asks]) expect(await thread.waiting()).toEqual([]);
    });
  }, 240_000);

  it("has LangGraph's own error where there is nothing to go on from", async () => {
    await withThreads(async (open, stateless) => {
      const fresh = await open("stop");
      expect(await fresh.wait()).toEqual({ __error__: EMPTY });
      expect((await fresh.created()).values).toEqual({ __error__: EMPTY });
      expect((await fresh.stream({ stream_mode: ["updates"] })).at(-1)).toEqual(["error", EMPTY]);
      expect(JSON.parse(await stateless("wait"))).toEqual({ __error__: EMPTY });
      expect(framesOf(await stateless("stream")).at(-1)).toEqual(["error", EMPTY]);
    });
  }, 240_000);
});
