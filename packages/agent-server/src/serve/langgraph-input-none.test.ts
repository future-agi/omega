// LangGraph's `input=None` through the LangGraph mount, against a scripted Studio: at a question the waiting run itself is the
// answer and nothing is started; everywhere else the start goes to Studio. The same against a real Python graph is
// langgraph-input-none.integration.test.ts.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  LANGGRAPH_ADMISSIONS,
  langgraphAdmission,
  langgraphDetail,
  langgraphMount,
} from "./mounts/langgraph/mount.js";
import {
  langgraphRunFailure,
  langgraphRunStatus,
  matchLangGraphRoute,
  NOTHING_TO_GO_ON_FROM,
} from "./mounts/langgraph/translate.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const AT = "2026-01-01T00:00:00.000Z";
const ASKS = [{ id: "int-1", value: "go on?" }];
const EMPTY_INPUT = { error: "EmptyInputError", message: "Received no input for __start__" };
type Listener = Parameters<typeof createServer>[1];

async function listen(listener: Listener): Promise<number> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as AddressInfo).port;
}

const said = (id: number, metadata: object) =>
  `id: ${id}\nevent: studio.langgraph\ndata: ${JSON.stringify({ kind: "studio.langgraph", metadata })}\n\n`;
/** The stored events of the waiting run: two values of the graph, one of a subgraph, then the values with the question. */
const STORED = [
  said(3, { mode: "values", ns: [], data: { steps: [] } }),
  said(5, { mode: "values", ns: [], data: { steps: ["a"] } }),
  said(6, { mode: "updates", ns: [], data: { a: { steps: ["a"] } } }),
  said(7, { mode: "values", ns: ["sub:1"], data: { inner: 1 } }),
  said(9, { mode: "values", ns: [], data: { steps: ["a"], __interrupt__: ASKS } }),
  `event: studio.replayed\ndata: ${JSON.stringify({ lastEventId: "12" })}\n\n`,
].join("");

interface Script {
  readonly status?: string;
  readonly interrupts?: readonly unknown[];
  readonly entryId?: string;
  readonly newest?: string;
  /** The operations the policy refuses, as `<METHOD> <path>`. */
  readonly refuse?: readonly string[];
}

/** A front with the mount, over a Studio whose thread `t-1` has one run `r-1` as `script` says; `asked` holds what reached Studio. */
async function front(script: Script = {}) {
  const asked: string[] = [];
  const cursors: Array<string | undefined> = [];
  const { status = "waiting", interrupts = ASKS, entryId = "graph", newest = "r-1" } = script;
  const run = {
    id: "r-1",
    threadId: "t-1",
    entryId,
    status,
    lastCheckpointId: "c-1",
    createdAt: AT,
    updatedAt: AT,
  };
  const native = { values: { steps: ["a"] }, next: ["ask"], tasks: [], interrupts };
  const answers: Record<string, unknown> = {
    "GET /studio/v1/entries/graph": {
      id: "graph",
      kind: "bridge",
      framework: "langgraph",
      label: "G",
    },
    "GET /studio/v1/entries/greet": { id: "greet", kind: "workflow", label: "W" },
    "GET /studio/v1/presets/mine": {
      id: "mine",
      entryId: "graph",
      name: "P",
      activeVersion: 1,
      createdAt: AT,
      updatedAt: AT,
    },
    "GET /studio/v1/threads/t-1/runs": { runs: [run], next: null },
    "GET /studio/v1/threads/t-1/state": {
      runId: newest,
      threadId: "t-1",
      values: {},
      next: [],
      native,
    },
    "GET /studio/v1/runs/r-1": run,
    "GET /studio/v1/runs/r-1/join": run,
    "GET /studio/v1/runs/r-1/state": {
      runId: "r-1",
      threadId: "t-1",
      status,
      values: {},
      next: [],
      native,
    },
  };
  const studio = await listen((req, res) => {
    const route = (req.url ?? "").split("?")[0]!;
    asked.push(`${req.method} ${route}`);
    req.resume();
    if (route === "/studio/v1/runs/r-1/stream") {
      const cursor = req.headers["last-event-id"];
      cursors.push(typeof cursor === "string" ? cursor : undefined);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const end = `event: studio.end\ndata: ${JSON.stringify({ status })}\n\n`;
      res.end(`${STORED}${end}`);
      return;
    }
    const started = req.method === "POST" && route === "/studio/v1/threads/t-1/runs";
    const value = started
      ? { ...run, id: "r-2", status: "queued" }
      : answers[`${req.method} ${route}`];
    res.writeHead(started ? 202 : value === undefined ? 404 : 200, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(value ?? {}));
  });
  const port = await listen((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://front");
      const match = matchLangGraphRoute(req.method ?? "GET", url.pathname)!;
      const admitted = await langgraphAdmission(req, match, url.searchParams, async () => {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk as Buffer);
        return Buffer.concat(parts);
      });
      const sendJson = (
        code: number,
        value: unknown,
        _head?: boolean,
        headers: Record<string, string> = {},
      ) => {
        res.writeHead(code, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if ("refused" in admitted)
        return sendJson(admitted.refused, langgraphDetail(admitted.refused));
      LANGGRAPH_ADMISSIONS.set(req, admitted);
      await langgraphMount.handle({
        req,
        res,
        method: req.method ?? "GET",
        pathname: url.pathname,
        studioPage: false,
        cors: {},
        tokenAccepted: true,
        upstream: { host: "127.0.0.1", port: studio, token: "inner" },
        authorize: async (method: string, route: string) =>
          script.refuse?.includes(`${method} ${route.split("?")[0]}`) === true ? 403 : undefined,
        authorizeAction: async () => undefined,
        draining: () => false,
        health: () => ({ status: 200, body: {} as never }),
        sendJson,
        sendError: (code: number) => sendJson(code, {}),
      });
    })();
  });
  const start = async (how: "" | "/wait" | "/stream", body: object = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/threads/t-1/runs${how}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assistant_id: "graph", input: null, ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    return {
      status: response.status,
      text: await response.text(),
      location: response.headers.get("content-location"),
    };
  };
  const writes = () => asked.filter((line) => !line.startsWith("GET "));
  return { start, writes, cursors };
}

describe("input=None at a question", () => {
  it("answers the waiting run with its question by wait, create and stream, and starts nothing", async () => {
    const { start, writes, cursors } = await front();
    const waited = await start("/wait");
    expect(JSON.parse(waited.text)).toEqual({ steps: ["a"], __interrupt__: ASKS });
    expect(waited.location).toBe("/threads/t-1/runs/r-1");
    expect(JSON.parse((await start("")).text)).toMatchObject({
      run_id: "r-1",
      status: "interrupted",
    });
    const streamed = await start("/stream", { stream_mode: ["values"] });
    expect(streamed.text).toContain(`"run_id":"r-1"`);
    // The stream begins at the graph's last values without the question: the second one of its own, not the subgraph's.
    expect(cursors).toEqual([undefined, "4"]);
    // An input that is left out is None as well, and what else a client sends beside it changes nothing.
    const more = {
      input: undefined,
      config: { recursion_limit: 9 },
      metadata: { seen: 1 },
      if_not_exists: "create",
    };
    expect(JSON.parse((await start("/wait", more)).text)).toHaveProperty("__interrupt__");
    expect(JSON.parse((await start("/wait", { assistant_id: "mine" })).text)).toHaveProperty(
      "__interrupt__",
    );
    expect(writes()).toEqual([]);
  });

  it("goes to Studio as a run of its own where no question waits, or where only such a run can do what is asked", async () => {
    const started = ["POST /studio/v1/threads/t-1/runs"];
    const cases: ReadonlyArray<readonly [string, Script, object]> = [
      ["a breakpoint", { interrupts: [] }, {}],
      ["a run that ended", { status: "succeeded" }, {}],
      ["a thread that went on", { newest: "r-9" }, {}],
      ["a run of another graph", { entryId: "other" }, {}],
      ["a message", {}, { input: { steps: ["hi"] } }],
      ["a start for later", {}, { after_seconds: 5 }],
      ["a webhook", {}, { webhook: "https://example.com/hook" }],
      ["another kind of agent", { entryId: "greet" }, { assistant_id: "greet" }],
      ["a caller who may not read the run", { refuse: ["GET /studio/v1/runs/r-1"] }, {}],
      ["a caller who may not list the runs", { refuse: ["GET /studio/v1/threads/t-1/runs"] }, {}],
    ];
    for (const [name, script, body] of cases) {
      const { start, writes } = await front(script);
      expect((await start("", body)).status, name).toBe(200);
      expect(writes(), name).toEqual(started);
    }
  });
});

describe("the words of LangGraph", () => {
  it("names a run without an input that had nothing to go on from, and no other failure", async () => {
    const failed = (error: unknown, input: unknown = null) => ({
      status: "failed",
      output: { error },
      steps: [{ input }],
    });
    for (const error of NOTHING_TO_GO_ON_FROM) {
      expect(langgraphRunFailure(failed(error))).toEqual(EMPTY_INPUT);
      expect(langgraphRunFailure(failed(error, "a text"))).toEqual({
        error: "RunError",
        message: "The run failed.",
      });
    }
    for (const run of [
      failed("ValueError: a text of the project"),
      failed(undefined),
      { output: null },
      {},
      null,
      undefined,
    ]) {
      expect(langgraphRunFailure(run)).toEqual({ error: "RunError", message: "The run failed." });
    }
  });

  it("knows the two sentences the Python bridge says", async () => {
    const source = await readFile(
      new URL("../../../../sdks/python/omega_bridge/adapters/langgraph.py", import.meta.url),
      "utf8",
    );
    expect(NOTHING_TO_GO_ON_FROM).toHaveLength(2);
    for (const sentence of NOTHING_TO_GO_ON_FROM)
      expect(source).toContain(`"${sentence.split(": ").at(-1)}"`);
  });

  it("keeps a run that another run carries on for `interrupted`, as while it waited", () => {
    const run = (cancellationReason?: string) => ({
      status: "cancelled",
      policy: { ...(cancellationReason === undefined ? {} : { cancellationReason }) },
    });
    expect(langgraphRunStatus(run("superseded"))).toBe("interrupted");
    expect(langgraphRunStatus(run())).toBe("interrupted");
    expect(langgraphRunStatus(run("studio_restart_queued"))).toBe("error");
  });
});
