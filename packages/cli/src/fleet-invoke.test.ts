import { readFileSync } from "node:fs";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fleetCommand, type FleetCommandIo } from "./fleet-command.js";

interface StandInOptions {
  /** The status each read of the run gives; the last one stays. */
  readonly statuses?: readonly string[];
  /** The status in the reply that starts the run. */
  readonly startedAs?: string;
  /** What the agent wrote, one message each. */
  readonly answers?: readonly string[];
  /** The run tells this output, and no messages. */
  readonly output?: unknown;
  /** The events, for each connection a function or the HTTP status that refuses it; the last one stays. */
  readonly events?: readonly (((events: Events) => void) | "no answer" | number)[];
  /** The server answers every read of a run with this HTTP status. */
  readonly readsRefused?: number;
}

interface Events {
  readonly request: http.IncomingMessage;
  readonly response: http.ServerResponse;
  /** One frame. Only the text of a message being written goes without an id. */
  send(type: string, data?: Record<string, unknown>, id?: number): void;
}

const RUN = "conv_1";
const AT = "2026-12-24T00:00:00Z";
const AGAIN =
  "Calling again starts the work a second time, unless both calls have the same --idempotency-key.";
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
): Promise<{ readonly url: string; readonly requests: http.IncomingMessage[] }> {
  const statuses = [...(options.statuses ?? ["done"])];
  const requests: http.IncomingMessage[] = [];
  let connections = 0;
  const server = http.createServer((req, res) => {
    requests.push(req);
    const path = (req.url ?? "/").split("?")[0]!;
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path.endsWith("/events")) {
      const play = options.events?.[Math.min(connections, options.events.length - 1)];
      connections += 1;
      if (play === "no answer") return;
      if (typeof play === "number") return send(play, { error: { message: "Not now." } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      play?.({
        request: req,
        response: res,
        send: (type, data = {}, id) => {
          const event = {
            schemaVersion: "omega-workspace/v1",
            seq: id ?? 1_000_000_000_001,
            conversationId: RUN,
            at: AT,
            type,
            ...data,
          };
          res.write(
            `${id === undefined ? "" : `id: ${id}\n`}event: ${type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        },
      });
      return;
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
    if (options.readsRefused !== undefined)
      return send(options.readsRefused, { error: { code: "refused", message: "Not permitted." } });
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
  return { url: `http://127.0.0.1:${port}`, requests };
}

/** Runs `omega fleet invoke helper "Say hello"` with more arguments; `terminal` makes stdout one. */
async function invoke(
  url: string,
  args: readonly string[],
  terminal = false,
  agent = "helper",
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const io: FleetCommandIo = {
    stdout: {
      isTTY: terminal,
      write: (chunk: string | Uint8Array) => ((stdout += chunk.toString()), true),
    },
    stderr: { write: (chunk: string | Uint8Array) => ((stderr += chunk.toString()), true) },
    env: { OMEGA_CONSOLE_URL: url },
  };
  const code = await fleetCommand(["invoke", agent, "Say hello", ...args], io);
  return { code, stdout, stderr };
}

describe("omega fleet invoke: the answer", () => {
  for (const surface of [[], ["--workspace"]] as const) {
    it(`is printed on a terminal, and a pipe gets the text of before (${surface[0] ?? "agent run"})`, async () => {
      const server = await standIn({
        statuses: ["active", "done"],
        answers: ["Let me think.", "Hello!\nHow are you?"],
      });
      expect((await invoke(server.url, surface, true)).stdout).toBe(
        `Run: ${RUN} (done)\nHello!\nHow are you?\n`,
      );
      expect(await invoke(server.url, surface)).toEqual({
        code: 0,
        stdout: `Run: ${RUN} (done)\n`,
        stderr: "",
      });
    });
  }

  it("is in --json as output and messages, beside every field of before", async () => {
    const server = await standIn({ answers: ["Hello!"] });
    const printed = JSON.parse((await invoke(server.url, ["--json"])).stdout) as Record<
      string,
      unknown
    >;
    expect(printed).toEqual({
      id: RUN,
      title: "Greeting",
      status: "done",
      createdAt: AT,
      output: "Hello!",
      messages: [
        { id: "m0", conversationId: RUN, role: "user", text: "Say hello", at: AT },
        { id: "m1", conversationId: RUN, role: "agent", text: "Hello!", at: AT },
      ],
    });
    expect(Object.keys(printed).slice(0, 4)).toEqual(["id", "title", "status", "createdAt"]);
  });

  it("is read once more when the run is over as soon as it is started", async () => {
    const server = await standIn({ startedAs: "done", answers: ["Hello!"] });
    expect((await invoke(server.url, [], true)).stdout).toBe(`Run: ${RUN} (done)\nHello!\n`);
    expect(server.requests).toHaveLength(2);
    // A pipe gets the text of before; the answer is in --json.
    expect((await invoke(server.url, [])).stdout).toBe(`Run: ${RUN} (done)\n`);
    const printed = JSON.parse((await invoke(server.url, ["--json"])).stdout) as { output: string };
    expect(printed.output).toBe("Hello!");
  });

  it("leaves the status that the start named as it is", async () => {
    const server = await standIn({
      startedAs: "waiting_approval",
      statuses: ["active"],
      answers: ["May I?"],
    });
    expect((await invoke(server.url, [], true)).stdout).toBe(
      `Run: ${RUN} (waiting_approval)\nMay I?\n`,
    );
  });

  it("cannot move the cursor or rewrite the terminal", async () => {
    const server = await standIn({ answers: ["safe\u001b[2J\u001b]0;title\u0007 text\u202e"] });
    const { stdout } = await invoke(server.url, [], true);
    expect(stdout).toContain("safe");
    expect(stdout).not.toMatch(/[\u001b\u0007\u202e]/u);
  });
});

/** One whole stream: a text, the status, the closing event. */
const whole =
  (text: string, status: string) =>
  (events: Events): void => {
    if (text !== "")
      events.send("message_delta", { messageId: "live-1", role: "agent", delta: text });
    events.send("status", { status }, 1);
    events.send("done", {}, 2);
    events.response.end();
  };

describe("omega fleet invoke: how the run ended", () => {
  const cases = [
    { status: "done", says: "" },
    {
      status: "error",
      says: `Run ${RUN} failed. See its steps with: omega fleet logs ${RUN}\n`,
    },
    {
      status: "canceled",
      says: `Run ${RUN} was stopped before it was done. See its steps with: omega fleet logs ${RUN}\n`,
    },
    {
      status: "refused",
      says: `Run ${RUN} was refused before it was done. See its steps with: omega fleet logs ${RUN}\n`,
    },
    {
      status: "interrupted",
      says: `Run ${RUN} was interrupted before it was done. See its steps with: omega fleet logs ${RUN}\n`,
    },
    {
      status: "waiting_approval",
      says: `Run ${RUN} waits for an approval or an answer. See it with: omega fleet approvals list --conversation ${RUN}\n`,
    },
  ];
  for (const { status, says } of cases) {
    it(`${status}: exit 0${says === "" ? "" : " with a line on stderr"}`, async () => {
      const server = await standIn({ statuses: [status] });
      const stdout = `Run: ${RUN} (${status})\n`;
      expect(await invoke(server.url, [])).toEqual({ code: 0, stdout, stderr: says });
    });

    it(`${status}: --stream tells it too, and a pipe keeps its closing line`, async () => {
      const server = await standIn({ statuses: [status], events: [whole("Hello!", status)] });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code: 0,
        stdout: `Hello!\n[done] run=${RUN} status=done\n`,
        stderr: says,
      });
      const word = status === "done" ? "done" : status;
      expect(await invoke(server.url, ["--stream"], true)).toEqual({
        code: 0,
        stdout: `Hello!\n[${word}] run=${RUN} status=${status}\n`,
        stderr: says,
      });
    });
  }

  it("a run that still works when the wait is over: exit 0 with a line on stderr", async () => {
    const now = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + (ahead += 10_000));
    const server = await standIn({ statuses: ["active"] });
    expect(await invoke(server.url, [])).toEqual({
      code: 0,
      stdout: `Run: ${RUN} (active)\n`,
      stderr: `Run ${RUN} is still working (active). ${AGAIN} See its status with: omega fleet runs helper\n`,
    });
    expect(server.requests.map((req) => req.method)).not.toContain("DELETE");
  });

  it("a start without an answer: exit 1, and a line that says that the run may have been started", async () => {
    const server = http.createServer((req) => void req.socket.destroy());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const torn = await invoke(`http://127.0.0.1:${port}`, []);
    expect(torn.code).toBe(1);
    expect(torn.stderr).toMatch(/^fleet invoke agent helper failed [^\n]+\n/u);
    expect(
      torn.stderr.endsWith(
        `\nThe run may have been started. ${AGAIN} See the runs with: omega fleet runs helper\n`,
      ),
    ).toBe(true);
    // Nobody listens there any more, so nothing was sent.
    await new Promise((resolve) => server.close(resolve));
    const refused = await invoke(`http://127.0.0.1:${port}`, []);
    expect(refused.code).toBe(1);
    expect(refused.stderr).not.toContain("may have been started");
  });

  it("--async says nothing more of a run that works", async () => {
    const server = await standIn();
    expect(await invoke(server.url, ["--async"])).toEqual({
      code: 0,
      stdout: `Run: ${RUN} (active)\n`,
      stderr: "",
    });
  });

  it("names the caller's --url in the commands it suggests, but for one that a shell would take apart", async () => {
    const { url } = await standIn({ statuses: ["error"], events: [whole("", "error")] });
    for (const args of [[], ["--stream"]])
      expect((await invoke("http://127.0.0.1:1", [...args, "--url", url])).stderr).toBe(
        `Run ${RUN} failed. See its steps with: omega fleet logs ${RUN} --url ${url}\n`,
      );
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      real(String(input).replace("/a&b", ""), init),
    );
    expect((await invoke("http://127.0.0.1:1", ["--url", `${url}/a&b`])).stderr).toBe(
      `Run ${RUN} failed. See its steps with: omega fleet logs ${RUN}\n`,
    );
  });

  it("puts no text of a server into a command to copy, and quotes the name of an agent", async () => {
    const id = "conv_1;touch${IFS}here";
    let status: string | undefined;
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ run: { id, ...(status === undefined ? {} : { status }) } }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const [next, command] of [
      ["error", "omega fleet logs ID"],
      ["paused", "omega fleet resume ID --run"],
      ["waiting_approval", "omega fleet approvals list --conversation ID"],
    ] as const) {
      status = next;
      const { stderr } = await invoke(url, []);
      expect(stderr).toContain(`Run ${id} `);
      expect(stderr.endsWith(` with: ${command}\n`)).toBe(true);
    }
    const now = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + (ahead += 10_000));
    status = "active";
    for (const [agent, shown] of [
      ["Sales team", '"Sales team"'],
      ["a\u001b[2Jb", "AGENT"],
    ] as const)
      expect(
        (await invoke(url, [], false, agent)).stderr.endsWith(` with: omega fleet runs ${shown}\n`),
      ).toBe(true);
  });

  it("--async tells of a start that names no run, and exits 0 as before", async () => {
    const server = http.createServer((_req, res) => void res.writeHead(202).end());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    expect(await invoke(`http://127.0.0.1:${port}`, ["--async"])).toEqual({
      code: 0,
      stdout: "Run: - (running)\n",
      stderr: "",
    });
  });

  it("prints the answer on a terminal when the events held no text", async () => {
    const server = await standIn({ answers: ["Hello!"], events: [whole("", "done")] });
    expect((await invoke(server.url, ["--stream"], true)).stdout).toBe(
      `Hello!\n[done] run=${RUN} status=done\n`,
    );
    // A pipe gets what the events held: the answer is in --json.
    expect((await invoke(server.url, ["--stream"])).stdout).toBe(`[done] run=${RUN} status=done\n`);
  });

  it("--stream --json keeps one line for each event", async () => {
    const server = await standIn({ statuses: ["error"], events: [whole("Hel", "error")] });
    const { stdout, stderr, code } = await invoke(server.url, ["--stream", "--json"]);
    const lines = stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.type)).toEqual(["message_delta", "status", "done"]);
    expect(Object.keys(lines[1]!)).toEqual(["id", "event", "type", "runId", "data"]);
    expect(stderr).toContain("failed");
    expect(code).toBe(0);
  });
});

const says = (events: Events, ...parts: string[]): void => {
  for (const delta of parts)
    events.send("message_delta", { messageId: "live-1", role: "agent", delta });
};
const completes = (events: Events, text: string, id: number, message = "m1"): void =>
  events.send(
    "message_complete",
    { message: { id: message, conversationId: RUN, role: "agent", text, at: AT } },
    id,
  );
const ends = (events: Events, status: string, id: number): void => {
  events.send("status", { status }, id);
  events.send("done", {}, id + 1);
  events.response.end();
};
/** The first connection: the run works, a part of the text comes, and the connection ends cleanly or is torn. */
const cutAfter =
  (text: string, hard = false) =>
  (events: Events): void => {
    events.send("status", { status: "active" }, 1);
    says(events, text);
    if (hard) setTimeout(() => events.response.destroy(), 20);
    else events.response.end();
  };
/** Shortens the waits between attempts, and keeps what they would have been. */
function quickWaits(): number[] {
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
    const wait = ms !== undefined && ms > 0 && ms <= 1_250 && ms % 250 === 0;
    if (wait) waits.push(ms);
    return real(run, wait ? 1 : ms);
  }) as typeof setTimeout);
  return waits;
}

/** Gives a request `ms` instead of its 45 seconds. */
function shortRequests(ms: number): void {
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((limit) =>
    real(limit === 45_000 ? ms : limit),
  );
}

describe("omega fleet invoke --stream: the text that the server does not send live", () => {
  const play = (events: Events): void => {
    says(events, "I check ");
    completes(events, "I check the stock.", 1);
    completes(events, "Two are left.", 2, "m2");
    ends(events, "done", 3);
  };

  it("is printed, each message on a line of its own", async () => {
    const { url } = await standIn({ events: [play] });
    for (const terminal of [true, false])
      expect((await invoke(url, ["--stream"], terminal)).stdout).toBe(
        `I check the stock.\nTwo are left.\n[done] run=${RUN} status=done\n`,
      );
  });

  it("does not come twice when the server sends all its events to every connection and no closing one", async () => {
    const { url, requests } = await standIn({
      events: [
        (events) => {
          says(events, "Two are left.");
          completes(events, "Two are left.", 1);
          events.send("status", { status: "done" }, 2);
          events.response.end();
        },
      ],
    });
    expect((await invoke(url, ["--stream"])).stdout).toBe("Two are left.\n");
    expect((await invoke(url, ["--stream"], true)).stdout).toBe(
      `Two are left.\n[done] run=${RUN} status=done\n`,
    );
    expect(requests.filter((req) => req.url?.endsWith("/events"))).toHaveLength(2);
  });

  it("is in no line of its own in --json, which holds the events as they came", async () => {
    const { url } = await standIn({ events: [play] });
    const lines = (await invoke(url, ["--stream", "--json"])).stdout.trimEnd().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual([
      "message_delta",
      "message_complete",
      "message_complete",
      "status",
      "done",
    ]);
  });
});

/** What the server sends, and what becomes of it. The Python client, the TypeScript client and the command run the same cases. */
interface TextCase {
  readonly name: string;
  /** The messages of a run that is over when its connection is lost. */
  readonly answers?: readonly string[];
  /** What the run then tells in place of its messages. */
  readonly output?: unknown;
  /** For each connection the status that refuses it, or its steps: live text and its id, a whole message and its id, a cut, or the closing event. */
  readonly connections: readonly ((readonly string[])[] | number)[];
  /** The text of each `message_delta` event of the two clients, and "|" for each `message_complete`. */
  readonly events: readonly string[];
  /** Nobody can know which text is missing. */
  readonly error?: boolean;
  /** The live text in `--json`: as it comes, and after a lost connection also what did not come live. */
  readonly json?: string;
  /** What the command prints before its closing line. */
  readonly printed?: string;
}
const textCases = JSON.parse(
  readFileSync(
    new URL("../../../sdks/python/omega_client/tests/fleet-text-cases.json", import.meta.url),
    "utf8",
  ),
) as readonly TextCase[];

describe("omega fleet invoke --stream: every word of the agent is printed once", () => {
  for (const { name, answers, output, connections, error, json, printed } of textCases) {
    if (json === undefined) continue;
    it(name, async () => {
      const stream = async (args: readonly string[], terminal?: boolean): Promise<string> => {
        quickWaits();
        const { url } = await standIn({
          statuses:
            answers === undefined
              ? [...connections.slice(1).map(() => "active"), "done"]
              : ["done"],
          answers: answers ?? [],
          output,
          events: connections.map((steps) =>
            typeof steps === "number"
              ? steps
              : (c: Events) => {
                  for (const [kind, id = "", words = ""] of steps) {
                    if (kind === "text")
                      c.send("message_delta", { messageId: id, role: "agent", delta: words });
                    if (kind === "whole") completes(c, words, Number(id.slice(1)), id);
                    if (kind === "cut") setTimeout(() => c.response.destroy(), 20);
                    if (kind === "done") ends(c, "done", 8);
                  }
                },
          ),
        });
        const { code, stdout, stderr } = await invoke(url, ["--stream", ...args], terminal);
        if (error === true) expect(stderr).toContain("part of its text may be missing here");
        else expect(stderr).toBe("");
        expect(code).toBe(error === true ? 1 : 0);
        vi.restoreAllMocks();
        return stdout;
      };
      const end = error === true ? "" : `[done] run=${RUN} status=done\n`;
      expect(await stream([], true)).toBe(`${printed}${end}`);
      // Without a closing event a pipe gets no closing line.
      expect(await stream([])).toBe(`${printed}${answers === undefined ? end : ""}`);
      const records = (await stream(["--json"]))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { data: { delta?: string } });
      expect(records.map(({ data }) => data.delta ?? "").join("")).toBe(json);
    });
  }
});

describe("omega fleet invoke --stream: a run that ended while the connection was lost", () => {
  it("gives the end of a cut text the id of its live text in --json", async () => {
    quickWaits();
    const { url } = await standIn({
      answers: ["I check the stock.", "Two are left."],
      events: [cutAfter("I check ", true), 503],
    });
    const records = (await invoke(url, ["--stream", "--json"])).stdout.trimEnd().split("\n");
    const texts = records.map(
      (line) => JSON.parse(line) as { data: { delta?: string; messageId?: string } },
    );
    expect(
      texts.flatMap(({ data }) => (data.delta === undefined ? [] : [[data.messageId, data.delta]])),
    ).toEqual([
      ["live-1", "I check "],
      ["live-1", "the stock."],
      ["m2", "Two are left."],
    ]);
  });

  const answers = ["I check the stock.", "Two are left.", "I set one aside."];
  const away: Record<string, NonNullable<StandInOptions["events"]>[number]> = {
    "refused with 503": 503,
    "refused with 403": 403,
    torn: (events) => void setTimeout(() => events.response.destroy(), 5),
    silent: () => undefined,
  };
  for (const [name, then] of Object.entries(away)) {
    it(`prints all its messages when the events are ${name}`, async () => {
      quickWaits();
      shortRequests(150);
      const first = await standIn({ answers, events: [cutAfter("I check ", true), then] });
      expect(await invoke(first.url, ["--stream"])).toEqual({
        code: 0,
        stdout: "I check the stock.\nTwo are left.\nI set one aside.\n",
        stderr: "",
      });
      // Only a refusal that will not change, and a server that lets a request wait to its end, are asked once.
      const connections = first.requests.filter((req) => req.url?.endsWith("/events"));
      expect(connections).toHaveLength(then === 503 || name === "torn" ? 7 : 2);
      const between = await standIn({
        answers,
        events: [
          (events) => {
            says(events, "I check the stock.");
            completes(events, "I check the stock.", 1);
            setTimeout(() => events.response.destroy(), 20);
          },
          then,
        ],
      });
      expect((await invoke(between.url, ["--stream"], true)).stdout).toBe(
        `I check the stock.\nTwo are left.\nI set one aside.\n[done] run=${RUN} status=done\n`,
      );
    });

    it(`says that text may be missing when the text printed begins none of them and the events are ${name}`, async () => {
      for (const status of ["done", "error"]) {
        quickWaits();
        shortRequests(150);
        const server = await standIn({
          statuses: [status],
          answers,
          events: [cutAfter("Perhaps ", true), then],
        });
        const result = await invoke(server.url, ["--stream"]);
        expect([result.code, result.stdout]).toEqual([1, "Perhaps \n"]);
        expect(result.stderr).toMatch(/^The connection was lost \([^\n]+\)\. [^\n]+\n$/u);
        expect(result.stderr).toContain(
          `). Run ${RUN} is over (${status}), but part of its text may be missing here. See its steps with: omega fleet logs ${RUN}\n`,
        );
        vi.restoreAllMocks();
      }
    });
  }
});

describe("omega fleet invoke --stream: a run that ended after a cut", () => {
  it("prints two messages that are the same words", async () => {
    quickWaits();
    const server = await standIn({
      answers: ["Checked.", "Checked."],
      events: [
        (events) => {
          completes(events, "Checked.", 1);
          setTimeout(() => events.response.destroy(), 20);
        },
        503,
      ],
    });
    expect((await invoke(server.url, ["--stream"], true)).stdout).toBe(
      `Checked.\nChecked.\n[done] run=${RUN} status=done\n`,
    );
  });

  it("says that text may be missing when the last message has no id and two of the run are the same words", async () => {
    quickWaits();
    const server = await standIn({
      answers: ["Checked.", "Checked."],
      events: [
        (events) => {
          completes(events, "Checked.", 1, "");
          setTimeout(() => events.response.destroy(), 20);
        },
        503,
      ],
    });
    const { code, stdout, stderr } = await invoke(server.url, ["--stream"]);
    expect([code, stdout]).toEqual([1, "Checked.\n"]);
    expect(stderr).toContain("part of its text may be missing here");
  });

  it("says that text may be missing when the server then has nothing more, but the text begins no message", async () => {
    const server = await standIn({
      answers: ["Two are left."],
      events: [cutAfter("Perhaps ", true), (events) => void events.response.end()],
    });
    const { code, stdout, stderr } = await invoke(server.url, ["--stream"]);
    expect([code, stdout]).toEqual([1, "Perhaps \n"]);
    expect(stderr).toContain("part of its text may be missing here");
  });
});

describe("omega fleet invoke --stream: a connection that is lost", () => {
  it("asks for the events once more when they have no ids and the text begins no message of the run", async () => {
    quickWaits();
    const { url } = await standIn({
      answers: ["Two are left."],
      events: [
        (events) => (
          says(events, "Perhaps "), void setTimeout(() => events.response.destroy(), 20)
        ),
        (events) => (
          says(events, "Perhaps two are left."), events.send("done"), void events.response.end()
        ),
      ],
    });
    expect(await invoke(url, ["--stream"])).toEqual({
      code: 0,
      stdout: `Perhaps two are left.\n[done] run=${RUN} status=done\n`,
      stderr: "",
    });
  });

  it("gives the last status once in --json when the server closes its events after it", async () => {
    const { url } = await standIn({
      events: [
        (events) => (events.send("status", { status: "done" }, 1), void events.response.end()),
      ],
    });
    const { code, stdout } = await invoke(url, ["--stream", "--json"]);
    expect([
      code,
      stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).type),
    ]).toEqual([0, ["status"]]);
  });

  for (const hard of [false, true]) {
    it(`is opened again from the last event id, and the text comes once (${hard ? "hard" : "clean"} cut)`, async () => {
      quickWaits();
      const again = (events: Events): void => (
        says(events, "Hello, world", "!"),
        completes(events, "Hello, world!", 2),
        ends(events, "done", 3)
      );
      const server = await standIn({
        statuses: ["active", "done"],
        events: [cutAfter("Hello, wor", hard), again],
      });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code: 0,
        stdout: `Hello, world!\n[done] run=${RUN} status=done\n`,
        stderr: "",
      });
      expect(
        server.requests
          .filter((req) => req.url?.endsWith("/events"))
          .map((req) => req.headers["last-event-id"]),
      ).toEqual([undefined, "1"]);
      expect(server.requests.filter((req) => req.method === "POST")).toHaveLength(1);
    });
  }

  it("goes on in the same line when the new connection gives the text another id", async () => {
    quickWaits();
    const live = (events: Events, delta: string): void =>
      events.send("message_delta", { messageId: "live-2", role: "agent", delta });
    for (const again of ["Hello, wor", "Hello, "]) {
      const server = await standIn({
        statuses: ["active", "done"],
        events: [
          cutAfter("Hello, wor", true),
          (events) => (
            live(events, again),
            live(events, "Hello, world!".slice(again.length, -1)),
            completes(events, "Hello, world!", 2),
            ends(events, "done", 3)
          ),
        ],
      });
      expect((await invoke(server.url, ["--stream"], true)).stdout).toBe(
        `Hello, world!\n[done] run=${RUN} status=done\n`,
      );
    }
  });

  it("knows what was printed when the live text began in the middle of a message", async () => {
    // One piece holds the end of a finished message and the start of the next: it is not printed, as its preview had no beginning.
    const first = (events: Events): void => {
      says(events, "e the order");
      completes(events, "I make the order.", 1);
      says(events, ".Th");
      setTimeout(() => events.response.destroy(), 20);
    };
    const again = (events: Events): void => (
      says(events, "The order is on"),
      completes(events, "The order is on its way.", 2, "m2"),
      ends(events, "done", 3)
    );
    const whole = "e the order\nI make the order.\nThe order is on its way.\n";
    for (const [events, end] of [
      [[first, again], `[done] run=${RUN} status=done\n`],
      [[first, 503], ""],
    ] as const) {
      quickWaits();
      const server = await standIn({
        statuses: end === "" ? ["done"] : ["active", "done"],
        answers: ["I make the order.", "The order is on its way."],
        events,
      });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code: 0,
        stdout: `${whole}${end}`,
        stderr: "",
      });
      vi.restoreAllMocks();
    }
  });

  it("goes on with a text that 1.12.3's printer already began, when two messages begin alike", async () => {
    quickWaits();
    const server = await standIn({
      statuses: ["active", "done"],
      events: [
        (events) => {
          says(events, "Check");
          completes(events, "Checked again.", 1);
          says(events, "C");
          says(events, "hecked");
          setTimeout(() => events.response.destroy(), 20);
        },
        (events) => (completes(events, "Checked again.", 2, "m2"), ends(events, "done", 3)),
      ],
    });
    expect((await invoke(server.url, ["--stream"], true)).stdout).toBe(
      `Checked again.\nChecked again.\n[done] run=${RUN} status=done\n`,
    );
  });

  it("prints a finished message once when the server gives it no role", async () => {
    quickWaits();
    const server = await standIn({
      statuses: ["active", "done"],
      events: [
        cutAfter("Hel", true),
        (events) => (
          says(events, "Hello, wor"),
          events.send("message_complete", { text: "Hello, world!" }, 2),
          ends(events, "done", 3)
        ),
      ],
    });
    expect((await invoke(server.url, ["--stream"])).stdout).toBe(
      `Hello, world!\n[done] run=${RUN} status=done\n`,
    );
  });

  it("leaves out text that comes again in other pieces, and gives the end of a message that was finished meanwhile", async () => {
    quickWaits();
    const server = await standIn({
      statuses: ["active", "active", "done"],
      events: [
        cutAfter("One two"),
        (events) => (says(events, "One", " two", " three"), events.response.end()),
        (events) => (completes(events, "One two three four", 2), ends(events, "done", 3)),
      ],
    });
    const { stdout } = await invoke(server.url, ["--stream", "--json"]);
    const records = stdout
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { type: string; data: { delta?: string; messageId?: string } },
      );
    expect(records.map((record) => record.data.delta).filter(Boolean)).toEqual([
      "One two",
      " three",
      " four",
    ]);
    expect(records.slice(1, 4).map((record) => record.data.messageId)).toEqual(
      Array<string>(3).fill("live-1"),
    );
    expect(records.map((record) => record.type)).toEqual([
      "status",
      ...Array<string>(3).fill("message_delta"),
      "message_complete",
      "status",
      "done",
    ]);
  });

  it("prints a text that does not begin with the part printed as it comes", async () => {
    quickWaits();
    const server = await standIn({
      statuses: ["active", "done"],
      events: [
        cutAfter("Hello. "),
        (events) => (
          says(events, "Good evening"),
          completes(events, "Good evening", 2),
          ends(events, "done", 3)
        ),
      ],
    });
    expect((await invoke(server.url, ["--stream"])).stdout).toBe(
      `Hello. \nGood evening\n[done] run=${RUN} status=done\n`,
    );
  });

  for (const half of [
    "data",
    "data:",
    "data: ",
    "data:\n",
    'data: {"type":"message_complete","mess',
  ]) {
    it(`prints no half event (${JSON.stringify(half)})`, async () => {
      quickWaits();
      const server = await standIn({
        statuses: ["active", "done"],
        events: [
          (events) => {
            events.send("status", { status: "active" }, 1);
            says(events, "Hel");
            events.response.end(`id: 2\nevent: message_complete\n${half}`);
          },
          (events) => (
            says(events, "Hello!"), completes(events, "Hello!", 2), ends(events, "done", 3)
          ),
        ],
      });
      const { stdout } = await invoke(server.url, ["--stream", "--json"]);
      const records = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; data: { delta?: string } });
      expect(records.map((record) => record.data.delta).filter(Boolean)).toEqual(["Hel", "lo!"]);
      expect(records.filter((record) => record.type === "message_complete")).toHaveLength(1);
      expect(
        server.requests
          .filter((req) => req.url?.endsWith("/events"))
          .map((req) => req.headers["last-event-id"]),
      ).toEqual([undefined, "1"]);
    });
  }

  const WAITS = `Run ${RUN} waits for an approval or an answer. See it with: omega fleet approvals list --conversation ${RUN}\n`;
  for (const args of [["--stream"], ["--stream", "--json"]]) {
    it(`says at once that the run waits for an approval, and goes on when it comes (${args.join(" ")})`, async () => {
      let stderr = "";
      let saidBefore = "";
      const server = await standIn({
        events: [
          (events) => {
            events.send("status", { status: "active" }, 1);
            says(events, "May I?");
            events.send("status", { status: "waiting_approval" }, 2);
            setTimeout(() => {
              saidBefore = stderr;
              events.send("status", { status: "active" }, 3);
              says(events, " Sent.");
              completes(events, "May I? Sent.", 4);
              ends(events, "done", 5);
            }, 200);
          },
        ],
      });
      let stdout = "";
      const code = await fleetCommand(["invoke", "helper", "Say hello", ...args], {
        stdout: { write: (chunk) => ((stdout += chunk.toString()), true) },
        stderr: { write: (chunk) => ((stderr += chunk.toString()), true) },
        env: { OMEGA_CONSOLE_URL: server.url },
      });
      expect([code, saidBefore, stderr]).toEqual([0, WAITS, WAITS]);
      if (args.length === 1) expect(stdout).toBe(`May I? Sent.\n[done] run=${RUN} status=done\n`);
      else expect(stdout.trimEnd().split("\n")).toHaveLength(8);
    });
  }

  for (const hard of [false, true]) {
    it(`comes back when the connection ends while the run waits, with the exit code of before (${hard ? "hard" : "clean"} cut)`, async () => {
      for (const known of [true, false]) {
        const server = await standIn({
          statuses: ["waiting_approval"],
          answers: ["May I send it?"],
          events: [
            (events) => {
              events.send("status", { status: "active" }, 1);
              says(events, "May I");
              // It asked before the connection was lost, or after that.
              if (known) {
                completes(events, "May I send it?", 2);
                events.send("status", { status: "waiting_approval" }, 3);
              }
              setTimeout(() => (hard ? events.response.destroy() : events.response.end()), 20);
            },
          ],
        });
        expect(await invoke(server.url, ["--stream"])).toEqual({
          code: hard ? 1 : 0,
          stdout: "May I send it?\n",
          stderr: WAITS,
        });
        expect(server.requests.filter((req) => req.url?.endsWith("/events"))).toHaveLength(1);
      }
    });
  }

  it("asks for the missed events of a run that is over again when they do not come at once", async () => {
    quickWaits();
    const torn = (events: Events): void => void events.response.destroy();
    const server = await standIn({
      events: [
        cutAfter("Hel", true),
        torn,
        torn,
        (events) => (
          events.send("tool_finished", {}, 2),
          completes(events, "Hello!", 3),
          ends(events, "done", 4)
        ),
      ],
    });
    const { stdout, stderr } = await invoke(server.url, ["--stream", "--json"]);
    expect(stdout).toContain('"tool_finished"');
    expect(stderr).toBe("");
  });

  for (const [what, act] of [
    ["holds the connection open", () => undefined],
    ["does not answer", "no answer"],
  ] as const) {
    it(`does not wait for the events of a finished run when the server ${what}`, async () => {
      shortRequests(150);
      const server = await standIn({ answers: ["Hello!"], events: [cutAfter("Hel"), act] });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code: 0,
        stdout: "Hello!\n",
        stderr: "",
      });
      expect(server.requests.filter((req) => req.url?.endsWith("/events"))).toHaveLength(2);
    });
  }

  it("asks on after the missed events that came, when a connection for them ends or its time is up", async () => {
    quickWaits();
    shortRequests(150);
    const server = await standIn({
      events: [
        cutAfter("Hel"),
        (events) => events.send("tool_started", {}, 2),
        (events) => (events.send("tool_output", {}, 3), events.response.end()),
        (events) => (
          events.send("tool_finished", {}, 4),
          completes(events, "Hello!", 5),
          ends(events, "done", 6)
        ),
      ],
    });
    const { stdout } = await invoke(server.url, ["--stream", "--json"]);
    expect(stdout).toContain('"tool_started"');
    expect(stdout).toContain('"tool_output"');
    expect(stdout).toContain('"tool_finished"');
  });

  it("does not ask for the events once more when they have no ids: the answer of the run ends them", async () => {
    const server = await standIn({
      answers: ["Hello!"],
      events: [
        (events) => (events.send("tool_started"), says(events, "Hel"), events.response.end()),
      ],
    });
    const { stdout } = await invoke(server.url, ["--stream", "--json"]);
    expect(stdout.match(/"type":"tool_started","runId"/gu)).toHaveLength(1);
    expect(stdout).toContain('"delta":"lo!"');
    expect(server.requests.filter((req) => req.url?.endsWith("/events"))).toHaveLength(1);
  });

  for (const refusal of [401, 403, 404]) {
    it(`ends as before when the server does not tell the status of the run (${refusal})`, async () => {
      const server = await standIn({
        readsRefused: refusal,
        events: [(events) => (says(events, "Hello!"), events.response.end())],
      });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code: 0,
        stdout: "Hello!\n",
        stderr: `Run ${RUN} may still go on: the server did not say how it stands. ${AGAIN} See its status with: omega fleet runs helper\n`,
      });
      expect(server.requests).toHaveLength(3);
    });
  }

  it("counts the attempts anew once the run is known to be over", async () => {
    quickWaits();
    const torn = (events: Events): void => void events.response.destroy();
    const server = await standIn({
      statuses: ["active", "active", "active", "done"],
      events: [cutAfter("Hel", true), ...Array<typeof torn>(7).fill(torn), whole("Hello!", "done")],
    });
    expect((await invoke(server.url, ["--stream"])).stdout).toBe(
      `Hello!\n[done] run=${RUN} status=done\n`,
    );
  });

  it("says only once that the run waited when the server does not tell how the run ended", async () => {
    const server = await standIn({
      readsRefused: 403,
      events: [
        (events) => {
          events.send("status", { status: "waiting_approval" }, 1);
          says(events, "Sent.");
          events.send("done", {}, 2);
          events.response.end();
        },
      ],
    });
    const { code, stderr } = await invoke(server.url, ["--stream"]);
    expect([code, stderr]).toEqual([0, WAITS]);
  });

  it("takes the end of the events for no status: the server is asked, and what it does not say is not made up", async () => {
    const closes = (events: Events): void => (
      events.send("done", {}, 2), void events.response.end()
    );
    const failed = await standIn({ statuses: ["error"], events: [closes] });
    expect((await invoke(failed.url, ["--stream"])).stderr).toContain(`Run ${RUN} failed.`);
    const silent = await standIn({ readsRefused: 403, events: [closes] });
    expect((await invoke(silent.url, ["--stream"])).stderr).toBe("");
  });

  it("goes on while the agent works in silence and the server closes a long connection now and then", async () => {
    quickWaits();
    const now = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
    const quiet = (events: Events): void => {
      ahead += 6_000;
      events.response.end();
    };
    const server = await standIn({
      statuses: [...Array<string>(8).fill("active"), "done"],
      events: [...Array<typeof quiet>(8).fill(quiet), whole("Hello!", "done")],
    });
    expect(await invoke(server.url, ["--stream"])).toEqual({
      code: 0,
      stdout: `Hello!\n[done] run=${RUN} status=done\n`,
      stderr: "",
    });
  });

  for (const status of ["done", "error", "canceled"]) {
    it(`ends with the real status of a run that is over (${status}), also when no closing event comes`, async () => {
      const closing = (events: Events): void => (
        completes(events, "Hello!", 2), ends(events, status, 3)
      );
      const silent = (events: Events): void => void events.response.end();
      for (const again of [closing, silent]) {
        const server = await standIn({
          statuses: [status],
          answers: ["Hello!"],
          events: [cutAfter("Hel"), again],
        });
        const result = await invoke(server.url, ["--stream"], true);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe(`Hello!\n[${status}] run=${RUN} status=${status}\n`);
        expect(result.stderr.includes(`Run ${RUN}`)).toBe(status !== "done");
        expect(server.requests).toHaveLength(4);
      }
    });
  }

  it("gives up after five attempts with growing waits: one line with the run, and the exit code of the first connection", async () => {
    for (const [hard, code] of [
      [false, 0],
      [true, 1],
    ] as const) {
      const waits = quickWaits();
      const server = await standIn({
        statuses: ["active"],
        events: [cutAfter("Hel", hard), (events) => (says(events, "Hel"), events.response.end())],
      });
      expect(await invoke(server.url, ["--stream"])).toEqual({
        code,
        stdout: "Hel\n",
        stderr: `The events ended before the run did. 5 new attempts brought nothing new. Run ${RUN} may still go on. ${AGAIN} See its status with: omega fleet runs helper\n`,
      });
      expect(waits).toEqual([250, 500, 750, 1_000, 1_250]);
      expect(server.requests.filter((req) => req.url?.endsWith("/events"))).toHaveLength(6);
      expect(server.requests.filter((req) => req.method === "POST")).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });
});
