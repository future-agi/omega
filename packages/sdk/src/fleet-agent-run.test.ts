import { readFileSync } from "node:fs";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FleetClient,
  FleetClientError,
  type FleetClientOptions,
  type FleetStreamEvent,
  type FleetStreamOptions,
} from "./fleet.js";

interface Connection {
  /** Sends one live event; text has no id, as on the real server. */
  send(type: string, data?: Record<string, unknown>, id?: number): void;
  readonly response: http.ServerResponse;
}

interface StandInOptions {
  /** The status each read of the run gives; the last one stays. */
  readonly statuses?: readonly string[];
  /** The status in the reply that starts the run. */
  readonly startedAs?: string;
  /** What the agent wrote, one message each. */
  readonly answers?: readonly string[];
  /** The run tells this output, and no messages. */
  readonly output?: unknown;
  /** Called at each read of the run. */
  readonly onRead?: () => void;
  /** What each connection to the live events does, or the HTTP status that refuses it; the last one stays. */
  readonly events?: readonly (((connection: Connection) => void) | "no answer" | number)[];
  /** Ends the answer to a start on Studio that waits for its run; left out, the run succeeds after 20 ms. */
  readonly studio?: (response: http.ServerResponse) => void;
  /** The server lets nobody read a run. */
  readonly readsRefused?: boolean;
}

const studioRun = (status: string): string =>
  JSON.stringify({
    id: RUN,
    workflowId: "helper",
    status,
    ...(status === "succeeded" ? { output: "Hello!" } : {}),
  });

const RUN = "conv_1";
const AT = "2026-12-24T00:00:00Z";
const servers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/**
 * Answers as the Console and Workspace server does: a run is read as `{ conversation, messages, receipts }` (under
 * `/os/agents` as `{ agent, run, messages, receipts }`), and a message holds its text as `text`.
 */
async function standIn(
  options: StandInOptions = {},
): Promise<{ readonly url: string; readonly requests: http.IncomingMessage[]; paths(): string[] }> {
  const statuses = [...(options.statuses ?? ["done"])];
  const events = [...(options.events ?? [])];
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    const path = (req.url ?? "/").split("?")[0]!;
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path.endsWith("/events") && events.length > 0) {
      const act = events.length > 1 ? events.shift()! : events[0]!;
      if (act === "no answer") return;
      if (typeof act === "number") return send(act, { error: { message: "Not now." } });
      const emit: Connection["send"] = (type, data = {}, id) => {
        res.write(
          `${id === undefined ? "" : `id: ${id}\n`}event: ${type}\ndata: ${JSON.stringify({ seq: id ?? 0, conversationId: RUN, at: AT, type, ...data })}\n\n`,
        );
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": hello\n\n");
      return act({ send: emit, response: res });
    }
    if (req.method === "GET") options.onRead?.();
    if (req.method === "GET" && options.readsRefused === true)
      return send(403, { error: { code: "forbidden", message: "Not permitted." } });
    if (path === "/studio/v1/runs" && req.headers.prefer !== "respond-async") {
      // As Studio does: the head at once, naming the run, when the caller asks for it; the run when it stops.
      if (req.headers.prefer === "respond-early") {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-location": `/studio/v1/runs/${RUN}`,
        });
        res.flushHeaders();
      }
      if (options.studio !== undefined) return options.studio(res);
      return void setTimeout(() => res.end(studioRun("succeeded")), 20);
    }
    if (path.startsWith("/studio/v1/runs")) {
      const status =
        req.method === "POST" ? "running" : statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      return send(req.method === "POST" ? 202 : 200, JSON.parse(studioRun(status)));
    }
    const os = path.startsWith("/os/agents/helper/runs");
    if (!os && !path.startsWith("/workspace/conversations"))
      return send(404, { error: { code: "not_found", message: "No such route." } });
    const conversation = (status: string): Record<string, unknown> => ({
      id: RUN,
      title: "Greeting",
      status,
      createdAt: AT,
    });
    const message = (role: string, text: string, index: number): Record<string, unknown> => ({
      id: `m${index}`,
      conversationId: RUN,
      role,
      text,
      at: AT,
    });
    if (req.method === "POST") {
      const started = conversation(options.startedAs ?? "active");
      return send(201, {
        ...(os ? { agent: { name: "helper" }, run: started } : { conversation: started }),
        firstMessage: message("user", "Say hello", 0),
      });
    }
    const read = {
      ...conversation(statuses.length > 1 ? statuses.shift()! : statuses[0]!),
      ...(options.output === undefined ? {} : { output: options.output }),
    };
    const messages = [
      message("user", "Say hello", 0),
      ...(options.answers ?? []).map((text, index) => message("agent", text, index + 1)),
    ];
    return send(200, {
      ...(os ? { agent: { name: "helper" }, run: read } : { conversation: read }),
      ...(options.output === undefined ? { messages } : {}),
      receipts: [{ id: "r1" }],
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    paths: () => requests.map((req) => `${req.method} ${req.url}`),
  };
}

describe("the answer of a run", () => {
  for (const surface of ["os", "workspace"] as const) {
    it(`comes back from invoke and getRun as output and messages (${surface})`, async () => {
      const server = await standIn({
        statuses: ["active", "done"],
        answers: ["Let me think.", "Hello!"],
      });
      const fleet = new FleetClient({ url: server.url });
      const invoked = await fleet.invoke("helper", "Say hello", { surface, pollIntervalMs: 5 });
      const read = await fleet.getRun(RUN, "helper", { surface });
      for (const run of [invoked, read]) {
        expect(run).toMatchObject({ id: RUN, status: "done", output: "Hello!", surface });
        expect(run.messages?.map((m) => [m.role, m.content, m.createdAt])).toEqual([
          ["user", "Say hello", AT],
          ["agent", "Let me think.", AT],
          ["agent", "Hello!", AT],
        ]);
        expect(run.raw).toEqual({ id: RUN, title: "Greeting", status: "done", createdAt: AT });
      }
    });
  }

  it("is read once more when the run is over as soon as it is started", async () => {
    const server = await standIn({ startedAs: "done", answers: ["Hello!"] });
    const run = await new FleetClient({ url: server.url }).invoke("helper", "Say hello");
    expect(run.output).toBe("Hello!");
    expect(server.paths()).toEqual([
      "POST /os/agents/helper/runs",
      `GET /os/agents/helper/runs/${RUN}`,
    ]);
  });

  it("is added to the run that the start named, and changes nothing else of it", async () => {
    const reply = (body: unknown): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify(body)));
    const asked: string[] = [];
    const run = await new FleetClient({
      url: "http://127.0.0.1:1",
      fetch: (url, init) => {
        asked.push(`${init?.method}`);
        return init?.method === "POST"
          ? reply({ conversation: { id: RUN, status: "waiting_approval", agent: "helper" } })
          : reply({
              conversation: { id: RUN, status: "active" },
              messages: [{ id: "m1", role: "agent", text: "May I?" }],
            });
      },
    }).invoke("helper", "Say hello", { surface: "workspace" });
    expect(asked).toEqual(["POST", "GET"]);
    expect(run).toMatchObject({ agent: "helper", status: "waiting_approval", output: "May I?" });
    expect(run.messages).toHaveLength(1);
  });

  it("comes from Studio also through a stand-in for fetch that answers without headers", async () => {
    const bare = { ok: true, status: 200, text: () => Promise.resolve(studioRun("succeeded")) };
    const fetch = (() => Promise.resolve(bare)) as unknown as typeof globalThis.fetch;
    const client = new FleetClient({ url: "http://127.0.0.1:1", mode: "studio", fetch });
    expect((await client.invoke("helper", "Say hello")).output).toBe("Hello!");
  });

  it("is absent when the agent wrote nothing, and is never the user's own message", async () => {
    const server = await standIn({ statuses: ["error"] });
    const run = await new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
      pollIntervalMs: 5,
    });
    expect(run.status).toBe("error");
    expect("output" in run).toBe(false);
    expect(run.messages).toHaveLength(1);
  });

  it("starts a run without waiting as before: one request, no answer yet", async () => {
    const server = await standIn({ answers: ["Hello!"] });
    const run = await new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
      async: true,
    });
    expect(run.status).toBe("active");
    expect("output" in run).toBe(false);
    expect(server.requests).toHaveLength(1);
  });
});

/** Lets the clock of the client run ahead by `ms` at each call of the function it returns. */
function takes(ms: number): () => void {
  const now = Date.now.bind(Date);
  let ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
  return () => {
    ahead += ms;
  };
}

async function failure(call: Promise<unknown>): Promise<FleetClientError> {
  const error = await call.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(FleetClientError);
  return error as FleetClientError;
}

describe("the wait for a run", () => {
  it("goes on for 10 minutes, and its error names the run and what to do", async () => {
    const server = await standIn({
      statuses: ["active", "active", "active", "done"],
      answers: ["Hello!"],
      onRead: takes(150_000),
    });
    const fleet = new FleetClient({ url: server.url });
    expect((await fleet.invoke("helper", "Say hello", { pollIntervalMs: 5 })).output).toBe(
      "Hello!",
    );

    const slow = await standIn({ statuses: ["active"], onRead: takes(150_000) });
    const error = await failure(
      new FleetClient({ url: slow.url }).invoke("helper", "Say hello", { pollIntervalMs: 5 }),
    );
    expect(error).toMatchObject({
      name: "FleetClientError",
      code: "timeout",
      status: null,
    });
    expect(error.message).toBe(
      `Timed out waiting for run ${RUN} to settle (last status: active). The run goes on: read it with getRun("${RUN}"). Calling again starts the work a second time, unless both calls have the same idempotencyKey. Set timeoutMs to wait longer.`,
    );
    expect(slow.requests).toHaveLength(5);
    expect(slow.paths().filter((path) => path.startsWith("POST"))).toHaveLength(1);
  });

  it("keeps a timeout that the caller set, for one call or for the client", async () => {
    const server = await standIn({ statuses: ["active"], onRead: takes(20_000) });
    const calls = [
      () =>
        new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
          timeoutMs: 45_000,
          pollIntervalMs: 5,
        }),
      () =>
        new FleetClient({ url: server.url, timeoutMs: 45_000 }).invoke("helper", "Say hello", {
          pollIntervalMs: 5,
        }),
    ];
    for (const call of calls) {
      const before = server.requests.length;
      const error = await failure(call());
      expect(error).toMatchObject({ code: "timeout" });
      expect(error.message).toContain(`getRun("${RUN}")`);
      expect(server.requests.length - before).toBeLessThan(6);
    }
  });

  it("names a run in the code of its error as one string, whatever the server calls it", async () => {
    const id = 'conv_1"); other("\\';
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ run: { id, status: "active" } }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const error = await failure(
      new FleetClient({ url }).invoke("helper", "Say hello", { timeoutMs: 60, pollIntervalMs: 5 }),
    );
    expect(error).toMatchObject({ code: "timeout" });
    expect(error.message).toContain(`read it with getRun(${JSON.stringify(id)}).`);
  });

  it("says that the run may have been started when a start gets no answer", async () => {
    const again =
      'The run may have been started: look with runs("helper"). Calling again starts the work a second time, unless both calls have the same idempotencyKey.';
    for (const torn of [false, true]) {
      const server = http.createServer((req) => void (torn && req.socket.destroy()));
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      for (const surface of ["os", "workspace", "studio"] as const) {
        const error = await failure(
          new FleetClient({ url, timeoutMs: 200 }).invoke("helper", "Say hello", { surface }),
        );
        expect(error).toMatchObject({ code: torn ? "network_error" : "timeout", status: null });
        expect(error.message.endsWith(`. ${again}`)).toBe(true);
      }
    }
    // Nobody listens there any more, so nothing was sent.
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as { port: number };
    await new Promise((resolve) => closed.close(resolve));
    const refused = await failure(
      new FleetClient({ url: `http://127.0.0.1:${port}` }).invoke("helper", "Say hello"),
    );
    expect(refused).toMatchObject({ code: "network_error" });
    expect(refused.message).not.toContain("may have been started");
  });

  it("gives one request 45 seconds, not the whole wait", async () => {
    const limits: number[] = [];
    const timer = vi.spyOn(globalThis, "setTimeout");
    const server = await standIn({ statuses: ["active", "done"] });
    await new FleetClient({ url: server.url }).invoke("helper", "Say hello", { pollIntervalMs: 5 });
    for (const [, ms] of timer.mock.calls)
      if (typeof ms === "number" && ms > 10_000) limits.push(ms);
    expect(limits.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...limits)).toBe(45_000);
  });

  for (const status of ["refused", "interrupted"]) {
    it(`ends with a run that was ${status}`, async () => {
      const server = await standIn({
        statuses: [status],
        studio: (res) => void res.end(studioRun(status)),
      });
      const client = new FleetClient({ url: server.url, mode: "studio", timeoutMs: 1_000 });
      expect(await client.invoke("helper", "Say hello")).toMatchObject({ id: RUN, status });
    });
  }

  it("ends at once when the caller aborts", async () => {
    const server = await standIn({ statuses: ["active"] });
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 50);
    const started = Date.now();
    const error = await failure(
      new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
        signal: caller.signal,
        pollIntervalMs: 30_000,
      }),
    );
    expect(error).toMatchObject({ code: "aborted" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(server.paths().filter((path) => !path.startsWith("GET"))).toEqual([
      "POST /os/agents/helper/runs",
    ]);
  });

  it("gets the answer from Studio with the start itself, so nobody needs the right to read runs for it", async () => {
    const server = await standIn({ readsRefused: true });
    for (const timeoutMs of [undefined, 45_000]) {
      const run = await new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
        surface: "studio",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      expect(run).toMatchObject({ id: RUN, status: "succeeded", output: "Hello!" });
    }
    expect(server.paths()).toEqual(Array(2).fill("POST /studio/v1/runs"));
    expect(server.requests.map((req) => req.headers.prefer)).toEqual(
      Array(2).fill("respond-early"),
    );
  });

  it("reads a Studio run by its id when it outlasts that one request, or when that connection is torn", async () => {
    const endings: Record<string, (res: http.ServerResponse) => void> = {
      outlasts: () => undefined,
      torn: (res) => void setTimeout(() => res.destroy(), 20),
      "ends without the run": (res) => void res.end(),
    };
    for (const [name, studio] of Object.entries(endings)) {
      const server = await standIn({ statuses: ["running", "succeeded"], studio });
      const real = globalThis.setTimeout;
      const quick = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation(((run: () => void, ms?: number) =>
          real(run, ms === 45_000 ? 200 : ms)) as typeof setTimeout);
      const run = await new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
        surface: "studio",
        pollIntervalMs: 5,
        headers: { authorization: "Bearer the-user" },
      });
      quick.mockRestore();
      expect([name, run.status, run.output]).toEqual([name, "succeeded", "Hello!"]);
      expect(server.paths()).toEqual([
        "POST /studio/v1/runs",
        ...Array<string>(2).fill(`GET /studio/v1/runs/${RUN}`),
      ]);
      expect(new Set(server.requests.map((req) => req.headers.authorization))).toEqual(
        new Set(["Bearer the-user"]),
      );
    }
  });

  it("counts the time of a start on Studio that was torn as a part of the wait", async () => {
    const minute = takes(60_000);
    const server = await standIn({
      statuses: ["running"],
      onRead: minute,
      studio: (res) => {
        for (let past = 0; past < 8; past += 1) minute();
        setTimeout(() => res.destroy(), 20);
      },
    });
    const error = await failure(
      new FleetClient({ url: server.url }).invoke("helper", "Say hello", {
        surface: "studio",
        pollIntervalMs: 5,
      }),
    );
    expect(error).toMatchObject({ code: "timeout" });
    expect(error.message).toContain(`getRun("${RUN}")`);
    expect(server.requests).toHaveLength(3);
  });

  it("names the Studio run when the caller's time is up, also when the run may not be read", async () => {
    const studio = (): void => undefined;
    const slow = await standIn({ studio });
    const late = await failure(
      new FleetClient({ url: slow.url }).invoke("helper", "Say hello", {
        surface: "studio",
        timeoutMs: 200,
      }),
    );
    expect(late).toMatchObject({ code: "timeout", status: null });
    expect(late.message).toBe(
      `Request to /studio/v1/runs timed out after 200ms. The run may still go on: read it with getRun("${RUN}"). Calling again starts the work a second time, unless both calls have the same idempotencyKey.`,
    );
    expect(slow.requests).toHaveLength(1);

    const closed = await standIn({ studio: (res) => void res.destroy(), readsRefused: true });
    const refused = await failure(
      new FleetClient({ url: closed.url }).invoke("helper", "Say hello", { surface: "studio" }),
    );
    // It may start runs and not read them: the error tells how its own request ended.
    expect(refused).toMatchObject({ code: "network_error", status: null });
    expect(refused.message).toContain(`The run may still go on: read it with getRun("${RUN}").`);
  });

  it("gives a start that fails after Studio named its run as the error it was before", async () => {
    const error = { code: "run_failed", message: "The run could not be saved." };
    const server = await standIn({
      studio: (res) => void res.end(JSON.stringify({ status: 500, error })),
    });
    expect(
      await failure(
        new FleetClient({ url: server.url }).invoke("helper", "Say hello", { surface: "studio" }),
      ),
    ).toMatchObject({ ...error, status: 500, details: error });
  });

  it("sends the headers of the call with every request it makes", async () => {
    const options = { headers: { authorization: "Bearer the-user" }, pollIntervalMs: 5 };
    const waited = await standIn({ statuses: ["active", "done"], answers: ["Hello!"] });
    expect(
      (await new FleetClient({ url: waited.url }).invoke("helper", "Hi", options)).output,
    ).toBe("Hello!");
    const streamed = await standIn({
      statuses: ["active", "done"],
      events: [
        (c) => (c.send("status", { status: "active" }, 1), c.response.end()),
        (c) => void c.response.end(),
      ],
    });
    expect((await follow(streamed.url, options)).events.at(-1)?.status).toBe("done");
    for (const { requests } of [waited, streamed]) {
      expect(requests.length).toBeGreaterThan(2);
      for (const request of requests)
        expect([request.url, request.headers.authorization]).toEqual([
          request.url,
          "Bearer the-user",
        ]);
    }
  });

  it("takes the number of retries of the call for the wait too", async () => {
    const server = await standIn({ statuses: ["active"] });
    const reads = (): number => server.requests.filter((req) => req.method === "GET").length;
    const away: typeof fetch = (url, init) =>
      init?.method === "GET" && reads() > 0
        ? Promise.resolve(new Response("{}", { status: (tries += 1) && 503 }))
        : fetch(url, init);
    let tries = 0;
    const error = await failure(
      new FleetClient({ url: server.url, fetch: away, retryBaseDelayMs: 1 }).invoke(
        "helper",
        "Say hello",
        { maxRetries: 0, pollIntervalMs: 5 },
      ),
    );
    expect(error).toMatchObject({ status: 503 });
    expect(tries).toBe(1);
  });

  it("sends the caller's idempotency key, and none of its own", async () => {
    const server = await standIn();
    const fleet = new FleetClient({ url: server.url });
    await fleet.invoke("helper", "Say hello", { idempotencyKey: "greeting-1", pollIntervalMs: 5 });
    await fleet.invoke("helper", "Say hello", { pollIntervalMs: 5 });
    expect(
      server.requests
        .filter((req) => req.method === "POST")
        .map((req) => req.headers["idempotency-key"]),
    ).toEqual(["greeting-1", undefined]);
  });
});

const text = (connection: Connection, ...parts: string[]): void => {
  for (const delta of parts)
    connection.send("message_delta", { messageId: "live-1", role: "agent", delta });
};
const complete = (connection: Connection, whole: string, id: number, message = "m1"): void =>
  connection.send(
    "message_complete",
    { message: { id: message, conversationId: RUN, role: "agent", text: whole, at: AT } },
    id,
  );
const close = (connection: Connection, status: string, id: number): void => {
  connection.send("status", { status }, id);
  connection.send("done", {}, id + 1);
  connection.response.end();
};
/** A connection that ends as an ordinary one does, and one that is torn. */
const cuts: Record<string, (connection: Connection) => void> = {
  clean: ({ response }) => void response.end(),
  hard: ({ response }) => void setTimeout(() => response.destroy(), 20),
};

async function follow(
  url: string,
  options: FleetStreamOptions = {},
  client: FleetClientOptions = {},
): Promise<{
  readonly events: FleetStreamEvent[];
  readonly text: string;
  readonly error?: unknown;
}> {
  const events: FleetStreamEvent[] = [];
  let error: unknown;
  try {
    for await (const event of new FleetClient({ url, ...client }).stream("helper", "Say hello", {
      reconnectDelayMs: 1,
      ...options,
    }))
      events.push(event);
  } catch (err) {
    error = err;
  }
  return {
    events,
    text: events.map((event) => event.text ?? "").join(""),
    ...(error === undefined ? {} : { error }),
  };
}

describe("the text that the server does not send live", () => {
  const live = async (
    play: (connection: Connection) => void,
    options?: FleetStreamOptions,
  ): Promise<readonly (readonly [string, string | undefined])[]> => {
    const server = await standIn({ events: [(c) => (play(c), close(c, "done", 9))] });
    const { events, error } = await follow(server.url, options);
    expect(error).toBeUndefined();
    return events.slice(0, -1).map((event) => [event.type, event.text]);
  };

  it("comes just before the event that holds the whole message, and belongs to the live text", async () => {
    const server = await standIn({
      events: [(c) => (text(c, "Two "), complete(c, "Two are left.", 1), close(c, "done", 2))],
    });
    const { events } = await follow(server.url);
    expect(events.map((event) => [event.type, event.text])).toEqual([
      ["message_delta", "Two "],
      ["message_delta", "are left."],
      ["message_complete", undefined],
      ["status", undefined],
    ]);
    expect(events[1]).toMatchObject({
      runId: RUN,
      agent: "helper",
      data: { messageId: "live-1", role: "agent", delta: "are left." },
    });
    expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(1);
  });

  it("is a whole message when none of it was sent live", async () => {
    expect(
      await live((c) => {
        text(c, "I check the stock.");
        complete(c, "I check the stock.", 1);
        complete(c, "Two are left.", 2, "m2");
      }),
    ).toEqual([
      ["message_delta", "I check the stock."],
      ["message_complete", undefined],
      ["message_delta", "Two are left."],
      ["message_complete", undefined],
    ]);
  });

  it("is the whole message when it is another text than the live one, and nothing when only the space around it differs", async () => {
    expect(
      await live((c) => {
        text(c, "Perhaps ");
        complete(c, "Two are left.", 1);
        text(c, "\nI set one aside.\n");
        complete(c, "I set one aside.", 2, "m2");
      }),
    ).toEqual([
      ["message_delta", "Perhaps "],
      ["message_delta", "Two are left."],
      ["message_complete", undefined],
      ["message_delta", "\nI set one aside.\n"],
      ["message_complete", undefined],
    ]);
  });

  it("does not make a message come twice whose live text lacks its beginning", async () => {
    expect(
      await live((c) => {
        text(c, "Two of **A", "4**");
        complete(c, "Two of **A4**", 1);
        // Console's event writer leaves out what repeats the end of the text before.
        text(c, "Set one ");
        complete(c, "**Set one aside.**", 2, "m2");
      }),
    ).toEqual([
      ["message_delta", "Two of **A"],
      ["message_delta", "4**"],
      ["message_complete", undefined],
      ["message_delta", "Set one "],
      ["message_delta", "aside.**"],
      ["message_complete", undefined],
    ]);
  });

  it("is the whole message when a text that the agent took back stands in the middle of it", async () => {
    expect(
      await live((c) => {
        text(c, "Two");
        complete(c, "I count: Two are left.", 1);
      }),
    ).toEqual([
      ["message_delta", "Two"],
      ["message_delta", "I count: Two are left."],
      ["message_complete", undefined],
    ]);
  });

  it("does not come twice when the server sends a message again, also while the next one is written", async () => {
    expect(
      await live((c) => {
        complete(c, "Two are left.", 1);
        complete(c, "Two are left.", 1);
        text(c, "I set ");
        complete(c, "Two are left.", 1);
        complete(c, "I set one aside.", 2, "m2");
      }),
    ).toEqual([
      ["message_delta", "Two are left."],
      ["message_complete", undefined],
      ["message_complete", undefined],
      ["message_delta", "I set "],
      ["message_complete", undefined],
      ["message_delta", "one aside."],
      ["message_complete", undefined],
    ]);
  });

  it("is left out for the first message after a resume, which the caller may have in part", async () => {
    expect(
      await live(
        (c) => {
          complete(c, "I check the stock.", 5);
          complete(c, "Two are left.", 6, "m2");
        },
        { runId: RUN, lastEventId: "4" },
      ),
    ).toEqual([
      ["message_complete", undefined],
      ["message_delta", "Two are left."],
      ["message_complete", undefined],
    ]);
  });
});

/** What the server sends, and what becomes of it. The Python client, the TypeScript client and the command run the same cases. */
interface TextCase {
  readonly name: string;
  /** The caller goes on after an event of an earlier stream. */
  readonly resumed?: boolean;
  /** The messages of a run that is over when its connection is lost. */
  readonly answers?: readonly string[];
  /** What the run then tells in place of its messages. */
  readonly output?: unknown;
  /** For each connection the status that refuses it, or its steps: live text and its id, a whole message and its id, a cut, or the closing event. */
  readonly connections: readonly ((readonly string[])[] | number)[];
  /** The text of each `message_delta` event, and "|" for each `message_complete`. */
  readonly events: readonly string[];
  /** Nobody can know which text is missing. */
  readonly error?: boolean;
}
const textCases = JSON.parse(
  readFileSync(
    new URL("../../../sdks/python/omega_client/tests/fleet-text-cases.json", import.meta.url),
    "utf8",
  ),
) as readonly TextCase[];

describe("every word of the agent comes once", () => {
  for (const each of textCases) {
    it(each.name, async () => {
      const server = await standIn({
        statuses: [each.answers === undefined ? "active" : "done"],
        answers: each.answers ?? [],
        output: each.output,
        events: each.connections.map((steps) =>
          typeof steps === "number"
            ? steps
            : (c: Connection) => {
                for (const [kind, id = "", words = ""] of steps) {
                  if (kind === "text")
                    c.send("message_delta", { messageId: id, role: "agent", delta: words });
                  if (kind === "whole") complete(c, words, Number(id.slice(1)), id);
                  if (kind === "cut") cuts.hard!(c);
                  if (kind === "done") close(c, "done", 8);
                }
              },
        ),
      });
      const options = each.resumed === true ? { runId: RUN, lastEventId: "1" } : {};
      const { events, error } = await follow(server.url, options);
      if (each.error === true) expect(error).toMatchObject({ code: "server_error" });
      else {
        expect(error).toBeUndefined();
        expect(events.at(-1)).toMatchObject({ type: "status", status: "done" });
      }
      expect(
        events
          .filter(({ type }) => type.startsWith("message_"))
          .map((event) => (event.type === "message_complete" ? "|" : event.text)),
      ).toEqual(each.events);
    });
  }
});

describe("the messages of a run that ended while its connection was lost", () => {
  const answers = ["I check the stock.", "Two are left.", "I set one aside."];
  const away: Record<string, NonNullable<StandInOptions["events"]>[number]> = {
    "refused with 503": 503,
    "refused with 403": 403,
    torn: ({ response }) => void setTimeout(() => response.destroy(), 5),
    silent: () => undefined,
    unanswered: "no answer",
  };
  for (const [name, then] of Object.entries(away)) {
    it(`come whole when the cut was in the first one and the events are ${name}`, async () => {
      const server = await standIn({
        answers: answers.slice(0, 2),
        events: [
          (c) => (c.send("status", { status: "active" }, 1), text(c, "I check "), cuts.hard!(c)),
          then,
        ],
      });
      const { events, error } = await follow(server.url, {}, { timeoutMs: 200 });
      expect(error).toBeUndefined();
      expect(events.map((event) => [event.type, event.text, event.status])).toEqual([
        ["status", undefined, "active"],
        ["message_delta", "I check ", undefined],
        ["message_delta", "the stock.", undefined],
        ["message_delta", "Two are left.", undefined],
        ["status", undefined, "done"],
      ]);
      expect(
        events.slice(1, 4).map(({ data }) => (data as { messageId?: string }).messageId),
      ).toEqual(["live-1", "live-1", "m2"]);
      // Only a refusal that will not change, and a server that lets a request wait to its end, are asked once.
      const connections = server.paths().filter((path) => path.endsWith("/events"));
      expect(connections).toHaveLength(then === 503 || name === "torn" ? 7 : 2);
    });

    it(`come without the one that was whole before, when the events are ${name}`, async () => {
      const server = await standIn({
        answers,
        events: [
          (c) => (text(c, "I check "), complete(c, "I check the stock.", 1), cuts.hard!(c)),
          then,
        ],
      });
      const { text: whole, events, error } = await follow(server.url, {}, { timeoutMs: 200 });
      expect(error).toBeUndefined();
      expect(whole).toBe("I check the stock.Two are left.I set one aside.");
      expect(events.at(-1)).toMatchObject({ type: "status", status: "done" });
    });

    for (const [what, options, begun] of [
      ["the caller resumed after an event", { runId: RUN, lastEventId: "4" }, ""],
      ["the text that came begins none of them", {}, "Perhaps "],
      [
        "the caller resumed and the text begins two of them",
        { runId: RUN, lastEventId: "4" },
        "I ",
      ],
    ] as const) {
      it(`end in an error with the run when ${what} and the events are ${name}`, async () => {
        const first = (c: Connection): void => {
          if (begun !== "") text(c, begun);
          cuts.hard!(c);
        };
        const server = await standIn({ answers, events: [first, then] });
        const result = await follow(server.url, options, { timeoutMs: 200 });
        expect(result.text).toBe(begun);
        expect(result.events).toHaveLength(begun === "" ? 0 : 1);
        expect(result.error).toMatchObject({
          name: "FleetClientError",
          code: then === 503 ? "server_error" : then === 403 ? "forbidden" : "network_error",
        });
        expect((result.error as Error).message).toMatch(
          /\. The run is over \(done\), but its last events could not be read, so part of its text may be missing: read it with getRun\("conv_1"\)\.$/u,
        );
      });
    }
  }

  it("come whole when two of them are the same words", async () => {
    const server = await standIn({
      answers: ["Checked.", "Checked."],
      events: [(c) => (complete(c, "Checked.", 1), cuts.hard!(c)), 503],
    });
    const { text: whole, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(whole).toBe("Checked.Checked.");
  });

  it("end in an error when a text was cut and the server then has nothing more, but the text begins none of them", async () => {
    const server = await standIn({
      answers,
      events: [
        (c) => (c.send("status", { status: "active" }, 1), text(c, "Perhaps "), cuts.hard!(c)),
        (c) => void c.response.end(),
      ],
    });
    const { text: whole, error } = await follow(server.url);
    expect(whole).toBe("Perhaps ");
    expect(error).toMatchObject({ code: "network_error" });
    expect((error as Error).message).toContain(`getRun("${RUN}")`);
  });

  it("end in the server's error when a caller resumes and the events are refused from the start", async () => {
    for (const [status, code] of [
      [503, "server_error"],
      [403, "forbidden"],
    ] as const) {
      const server = await standIn({ answers, events: [status] });
      const { events, error } = await follow(server.url, { runId: RUN, lastEventId: "4" });
      expect(events).toEqual([]);
      expect(error).toMatchObject({ code, status });
    }
  });

  it("come whole after a resume when the text that came begins one of them", async () => {
    const server = await standIn({
      answers,
      events: [(c) => (text(c, "Two "), cuts.hard!(c)), 503],
    });
    const { text: whole, error } = await follow(server.url, { runId: RUN, lastEventId: "4" });
    expect(error).toBeUndefined();
    expect(whole).toBe("Two are left.I set one aside.");
  });

  it("are asked for again on a server without event ids when nobody can know what is missing", async () => {
    const server = await standIn({
      answers: ["Two are left."],
      events: [
        (c) => (text(c, "Perhaps "), cuts.hard!(c)),
        (c) => (text(c, "Perhaps two are left."), c.send("done"), c.response.end()),
      ],
    });
    const { text: whole, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(whole).toBe("Perhaps two are left.");
  });

  it("come once when the connection is cut in a live text that lacks its beginning", async () => {
    const server = await standIn({
      statuses: ["active"],
      events: [
        (c) => {
          text(c, "Two of **A4**");
          complete(c, "Two of **A4**", 1);
          text(c, "Set one ");
          cuts.hard!(c);
        },
        (c) => {
          text(c, "**Set one ", "aside");
          complete(c, "**Set one aside.**", 2, "m2");
          close(c, "done", 3);
        },
      ],
    });
    const { events, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(
      events.filter((event) => event.type === "message_delta").map((event) => event.text),
    ).toEqual(["Two of **A4**", "Set one ", "aside", ".**"]);
  });

  it("are not missed when the server gave all its events, whatever its reply says", async () => {
    for (const id of [1, undefined]) {
      const server = await standIn({
        answers: ["Two are left."],
        events: [
          (c) => (c.send("tool_started", {}, id), text(c, "Perhaps "), c.response.end()),
          (c) => void c.response.end(),
        ],
      });
      const { events, error } = await follow(server.url);
      expect(error).toBeUndefined();
      expect(events.map((event) => event.type)).toEqual([
        "tool_started",
        "message_delta",
        "status",
      ]);
    }
  });
});

describe("a live connection that is lost", () => {
  for (const [kind, cut] of Object.entries(cuts)) {
    it(`is opened again from the last event id, and the text comes once (${kind} cut)`, async () => {
      const server = await standIn({
        statuses: ["active"],
        events: [
          (c) => {
            c.send("status", { status: "active" }, 1);
            text(c, "Hello", ", wor");
            cut(c);
          },
          (c) => {
            text(c, "Hello, world", "!");
            complete(c, "Hello, world!", 2);
            close(c, "done", 3);
          },
        ],
      });
      const { events, text: whole, error } = await follow(server.url);
      expect(error).toBeUndefined();
      expect(whole).toBe("Hello, world!");
      expect(events.map((event) => event.type)).toEqual([
        "status",
        "message_delta",
        "message_delta",
        "message_delta",
        "message_delta",
        "message_complete",
        "status",
      ]);
      expect(events[3]).toMatchObject({ text: "ld", data: { delta: "ld" } });
      expect(
        server.requests
          .filter((req) => req.url?.endsWith("/events"))
          .map((req) => req.headers["last-event-id"]),
      ).toEqual([undefined, "1"]);
      expect(server.paths().filter((path) => path.startsWith("POST"))).toHaveLength(1);
    });
  }

  it("leaves out the text handed on, in whatever pieces it comes again, over several cuts", async () => {
    const server = await standIn({
      statuses: ["active"],
      events: [
        (c) => (c.send("status", { status: "active" }, 1), text(c, "One two"), c.response.end()),
        (c) => (text(c, "One"), c.response.end()),
        (c) => (text(c, "One", " two", " three"), c.response.end()),
        (c) => (
          text(c, "One two three"),
          text(c, " four"),
          complete(c, "One two three four", 2),
          close(c, "done", 3)
        ),
      ],
    });
    expect((await follow(server.url)).text).toBe("One two three four");
  });

  it("hands on a text that does not begin with the part handed on as it comes", async () => {
    const server = await standIn({
      statuses: ["active"],
      events: [
        (c) => (c.send("status", { status: "active" }, 1), text(c, "Hello"), c.response.end()),
        (c) => (text(c, "Good evening"), complete(c, "Good evening", 2), close(c, "done", 3)),
      ],
    });
    expect((await follow(server.url)).events.map((event) => event.text).filter(Boolean)).toEqual([
      "Hello",
      "Good evening",
    ]);
  });

  it("gives the end of a message that was finished while the connection was away", async () => {
    const server = await standIn({
      statuses: ["active"],
      events: [
        (c) => (
          c.send("status", { status: "active" }, 1), text(c, "First, I re"), c.response.end()
        ),
        (c) => {
          complete(c, "First, I read it.", 2);
          c.send("message_delta", { messageId: "live-2", role: "agent", delta: " Then I answer." });
          complete(c, " Then I answer.", 3);
          close(c, "done", 4);
        },
      ],
    });
    expect((await follow(server.url)).text).toBe("First, I read it. Then I answer.");
  });

  for (const half of [
    "data",
    "data:",
    "data: ",
    "data:\n",
    'data: {"type":"message_complete","mess',
  ]) {
    it(`does not hand on half an event that the cut left (${JSON.stringify(half)})`, async () => {
      const server = await standIn({
        statuses: ["active"],
        events: [
          (c) => {
            c.send("status", { status: "active" }, 1);
            text(c, "Hel");
            c.response.end(`id: 2\nevent: message_complete\n${half}`);
          },
          (c) => (text(c, "Hello!"), complete(c, "Hello!", 2), close(c, "done", 3)),
        ],
      });
      const { events, text: whole } = await follow(server.url);
      expect(whole).toBe("Hello!");
      expect(events.map((event) => event.type)).toEqual([
        "status",
        "message_delta",
        "message_delta",
        "message_complete",
        "status",
      ]);
      expect(
        server.requests
          .filter((req) => req.url?.endsWith("/events"))
          .map((req) => req.headers["last-event-id"]),
      ).toEqual([undefined, "1"]);
    });
  }

  for (const [kind, cut] of Object.entries(cuts)) {
    for (const status of ["done", "error"]) {
      it(`goes on with a run that asked for an approval meanwhile, however long it then works (${kind} cut, ${status})`, async () => {
        const server = await standIn({
          statuses: ["waiting_approval"],
          events: [
            (c) => (c.send("status", { status: "active" }, 1), text(c, "May I?"), cut(c)),
            (c) =>
              void setTimeout(() => (complete(c, "May I? Sent.", 2), close(c, status, 3)), 600),
          ],
        });
        const { events, text: whole, error } = await follow(server.url, {}, { timeoutMs: 200 });
        expect(error).toBeUndefined();
        expect(whole).toBe("May I? Sent.");
        expect(events.at(-1)).toMatchObject({ type: "status", status, terminal: true });
      });
    }
  }

  it("ends with the status of a run that still waits when the server ends its events each time", async () => {
    const server = await standIn({
      statuses: ["waiting_approval"],
      events: [(c) => (c.send("status", { status: "active" }, 1), c.response.end())],
    });
    const { events, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "status", status: "waiting_approval" });
    expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(6);
  });

  it("tries again when the missed events of a run that is over do not come at once", async () => {
    const server = await standIn({
      events: [
        (c) => (c.send("status", { status: "active" }, 1), cuts.hard!(c)),
        (c) => cuts.hard!(c),
        (c) => cuts.hard!(c),
        (c) => (c.send("tool_finished", {}, 2), complete(c, "Hello!", 3), close(c, "done", 4)),
      ],
    });
    const { events, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      "status",
      "tool_finished",
      "message_delta",
      "message_complete",
      "status",
    ]);
  });

  it("asks on after the missed events that came, when a connection for them ends or its time is up", async () => {
    const server = await standIn({
      events: [
        (c) => (c.send("status", { status: "active" }, 1), c.response.end()),
        (c) => c.send("tool_started", {}, 2),
        (c) => (c.send("tool_output", {}, 3), c.response.end()),
        (c) => (c.send("tool_finished", {}, 4), close(c, "done", 5)),
      ],
    });
    const { events, error } = await follow(server.url, {}, { timeoutMs: 200 });
    expect(error).toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      "status",
      "tool_started",
      "tool_output",
      "tool_finished",
      "status",
    ]);
  });

  it("does not ask for the events once more when they have no ids: the answer of the run ends them", async () => {
    const server = await standIn({
      answers: ["Hello!"],
      events: [(c) => (c.send("tool_started"), text(c, "Hel"), c.response.end())],
    });
    const { events, text: whole } = await follow(server.url);
    expect(whole).toBe("Hello!");
    expect(events.map((event) => event.type)).toEqual([
      "tool_started",
      "message_delta",
      "message_delta",
      "status",
    ]);
    expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(1);
  });

  it("makes up no text for a caller who resumes after an event: only what is missing of the text it hands on", async () => {
    const resumed = { runId: RUN, lastEventId: "9" };
    const silent = await standIn({ answers: ["Hello!"], events: [(c) => void c.response.end()] });
    expect((await follow(silent.url, resumed)).events.map((event) => event.type)).toEqual([
      "status",
    ]);
    const cut = await standIn({
      answers: ["Hello!"],
      events: [(c) => (text(c, "Hel"), c.response.end()), (c) => void c.response.end()],
    });
    expect((await follow(cut.url, resumed)).text).toBe("Hello!");
  });

  for (const status of ["done", "error", "canceled"]) {
    it(`ends with the real status when the run ended meanwhile (${status})`, async () => {
      const server = await standIn({
        statuses: [status],
        answers: ["Hello!"],
        events: [
          (c) => (c.send("status", { status: "active" }, 1), text(c, "Hel"), c.response.end()),
          (c) => (complete(c, "Hello!", 2), close(c, status, 3)),
        ],
      });
      const { events, text: whole, error } = await follow(server.url);
      expect(error).toBeUndefined();
      expect(whole).toBe("Hello!");
      expect(events.at(-1)).toMatchObject({ type: "status", status, terminal: true });
      expect(server.requests).toHaveLength(4);
    });

    it(`ends when the server never sends a closing event: the run's status decides (${status})`, async () => {
      const server = await standIn({
        statuses: [status],
        answers: ["Hello!"],
        events: [
          (c) => (c.send("status", { status: "active" }, 1), text(c, "Hel"), c.response.end()),
          (c) => void c.response.end(),
        ],
      });
      const { events, text: whole, error } = await follow(server.url);
      expect(error).toBeUndefined();
      expect(whole).toBe("Hello!");
      expect(events.at(-1)).toMatchObject({
        event: "status",
        type: "status",
        status,
        terminal: true,
        runId: RUN,
      });
      expect(server.requests).toHaveLength(4);
    });
  }

  for (const [what, act] of [
    ["holds the connection open", () => undefined],
    ["does not answer", "no answer"],
  ] as const) {
    it(`does not wait for the events of a finished run when the server ${what}`, async () => {
      const server = await standIn({
        answers: ["Hello!"],
        events: [(c) => (c.send("status", { status: "active" }, 1), c.response.end()), act],
      });
      const { events, error } = await follow(server.url, {}, { timeoutMs: 200 });
      expect(error).toBeUndefined();
      expect(events.map((event) => [event.type, event.text, event.status])).toEqual([
        ["status", undefined, "active"],
        ["message_delta", "Hello!", undefined],
        ["status", undefined, "done"],
      ]);
      expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(2);
    });
  }

  for (const refusal of [401, 403, 404]) {
    it(`ends as before when the server does not tell the status of the run (${refusal})`, async () => {
      const seen: string[] = [];
      const server = http.createServer((req, res) => {
        seen.push(req.url!);
        if (!req.url!.endsWith("/events")) return void res.writeHead(refusal).end("{}");
        res.end('event: token\ndata: {"text":"Hello!"}\n\n');
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { events, error } = await follow(
        `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        { runId: RUN },
      );
      expect(error).toBeUndefined();
      expect(events.map((event) => event.text)).toEqual(["Hello!"]);
      expect(seen).toHaveLength(2);
    });
  }

  it("gives up after five new attempts with growing waits, and the error names the run", async () => {
    const waits: number[] = [];
    const timer = vi.spyOn(globalThis, "setTimeout");
    const server = await standIn({
      statuses: ["active"],
      events: [
        (c) => (c.send("status", { status: "active" }, 1), text(c, "Hel"), cuts.hard!(c)),
        (c) => (text(c, "Hel"), cuts.hard!(c)),
      ],
    });
    const { text: whole, error } = await follow(server.url, { reconnectDelayMs: 7 });
    for (const [, ms] of timer.mock.calls)
      if (typeof ms === "number" && ms % 7 === 0 && ms <= 35 && ms > 0) waits.push(ms);
    expect(whole).toBe("Hel");
    expect(error).toMatchObject({
      name: "FleetClientError",
      code: "network_error",
      status: null,
    });
    expect((error as Error).message).toContain(
      `. 5 new attempts brought nothing new. The run may still go on: read it with getRun("${RUN}"). Calling again starts the work a second time, unless both calls have the same idempotencyKey.`,
    );
    expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(6);
    expect(waits).toEqual([7, 14, 21, 28, 35]);
    expect(server.paths().filter((path) => path.startsWith("POST"))).toEqual([
      "POST /os/agents/helper/runs",
    ]);
    // A stream that only follows a run started nothing.
    const followed = await follow(server.url, { runId: RUN });
    expect((followed.error as Error).message).toMatch(
      /The run may still go on: read it with getRun\("conv_1"\)\.$/u,
    );
  });

  it("counts only attempts in a row that bring nothing new", async () => {
    const parts = "abcdefgh".split("");
    const server = await standIn({
      statuses: ["active"],
      events: [
        ...parts.map(
          (_, index) => (c: Connection) => (
            text(c, parts.slice(0, index + 1).join("")), c.response.end()
          ),
        ),
        (c: Connection) => (complete(c, "abcdefgh", 2), close(c, "done", 3)),
      ],
    });
    const { text: whole, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(whole).toBe("abcdefgh");
  });

  it("counts the attempts anew once the run is known to be over", async () => {
    const server = await standIn({
      statuses: ["active", "active", "active", "done"],
      events: [
        (c) => (text(c, "Hel"), cuts.hard!(c)),
        ...Array<(c: Connection) => void>(7).fill((c) => cuts.hard!(c)),
        (c) => (complete(c, "Hello!", 1), close(c, "done", 2)),
      ],
    });
    const { text: whole, error } = await follow(server.url, { surface: "os" });
    expect(error).toBeUndefined();
    expect(whole).toBe("Hello!");
  });

  it("goes on while the agent works in silence and the server closes a long connection now and then", async () => {
    const later = takes(6_000);
    const quiet = (c: Connection): void => (later(), void c.response.end());
    const server = await standIn({
      statuses: ["active"],
      events: [
        ...Array<typeof quiet>(8).fill(quiet),
        (c) => (complete(c, "Hello!", 2), close(c, "done", 3)),
      ],
    });
    const { events, error } = await follow(server.url);
    expect(error).toBeUndefined();
    expect(events.at(-1)?.status).toBe("done");
  });

  it("ends at once when the caller aborts while it waits, and leaves the run alone", async () => {
    const caller = new AbortController();
    const server = await standIn({ statuses: ["active"], events: [(c) => void c.response.end()] });
    setTimeout(() => caller.abort(), 100);
    const started = Date.now();
    const { error } = await follow(server.url, { signal: caller.signal, reconnectDelayMs: 30_000 });
    expect(error).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    const requests = server.paths();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.paths()).toEqual(requests);
    expect(requests).toEqual([
      "POST /os/agents/helper/runs",
      `GET /os/agents/helper/runs/${RUN}/events`,
      `GET /os/agents/helper/runs/${RUN}`,
    ]);
  });

  it("does not connect again when the caller switched that off", async () => {
    const server = await standIn({
      statuses: ["active"],
      events: [(c) => (text(c, "Hel"), c.response.end())],
    });
    const { text: whole, error } = await follow(server.url, { maxReconnects: 0 });
    expect(error).toBeUndefined();
    expect(whole).toBe("Hel");
    expect(server.paths().filter((path) => path.endsWith("/events"))).toHaveLength(1);
  });
});
