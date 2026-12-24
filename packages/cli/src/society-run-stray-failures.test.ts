/**
 * `omega society run` when a server fails one request and not the tools: a stray HTTP 500, or a file that is too long for
 * the model. The members keep their tools and read the files of their parts. A local server; no other network.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveSocietyModel,
  runSocietyRunSubcommand,
  type SocietyRunReport,
} from "./society-run-command.js";

const WORDS: Readonly<Record<string, string>> = {
  "one.txt": "WORD-ALPHA",
  "two.txt": "WORD-BETA",
  "three.txt": "WORD-GAMMA",
};
const FILES = Object.keys(WORDS);
const GOAL = { 1: "Read one.txt and report its word", 3: `Read ${FILES.join(", ")}` } as const;
const KEY = ["sk", "agentcc", "society", "stray", "fixture", "12345678"].join("-");

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-stray-"));
  for (const [name, word] of Object.entries(WORDS))
    await writeFile(path.join(home, name), `${word}\n`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A member's request: it offers tools (`T`), holds what they returned (`R`), or neither (`n`). */
type Sort = "T" | "R" | "n";
interface Failure {
  readonly status: number;
  readonly message: string;
}
/** Which failure to answer with, if any: `nth` counts the requests of its sort, `chars` is the request's length. */
type Fail = (sort: Sort, nth: number, chars: number) => Failure | undefined;

/** A server whose model reads the file its part names, says so when it has no tool for it, and joins what it is shown. */
async function serving(parts: number, fail: Fail, work: (base: string) => Promise<void>) {
  const sent: string[] = [];
  const seen: Record<Sort, number> = { T: 0, R: 0, n: 0 };
  const waiting: (() => void)[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { messages, tools, stream } = JSON.parse(body) as {
      messages: { role: string; content?: unknown; tool_calls?: unknown }[];
      tools?: { function: { name: string } }[];
      stream?: boolean;
    };
    const text = messages.map((message) => JSON.stringify(message.content ?? "")).join("\n");
    const holds = messages.some((message) => message.role === "tool");
    const reads = tools?.some((tool) => tool.function.name === "file_read") === true;
    const reply = (status: number, type: string, content: string) => {
      res.writeHead(status, { "content-type": type });
      res.end(content);
    };
    const answer = (message: Record<string, unknown>) => {
      const finish_reason = message.tool_calls === undefined ? "stop" : "tool_calls";
      const full = { role: "assistant", content: null, ...message };
      const json = JSON.stringify({
        id: "x",
        choices: [{ index: 0, message: full, delta: full, finish_reason }],
      });
      if (stream) reply(200, "text/event-stream", `data: ${json}\n\ndata: [DONE]\n\n`);
      else reply(200, "application/json", json);
    };
    if (text.includes("ONLY a JSON object")) {
      const subtasks = FILES.slice(0, parts).map((name) => `Report the word in ${name}`);
      answer({ content: JSON.stringify({ subtasks, why: "one for each file" }) });
      return;
    }
    if (holds || reads || text.includes("you have none in this run")) {
      const sort: Sort = holds ? "R" : reads ? "T" : "n";
      const failure = fail(sort, ++seen[sort], text.length);
      sent.push(`${sort}${failure === undefined ? "" : "!"}`);
      // The first member calls of a team arrive before any of them is answered.
      if (sort === "T" && seen.T <= parts) {
        if (seen.T < parts) await new Promise<void>((resolve) => waiting.push(resolve));
        else for (const go of waiting) go();
      }
      if (failure !== undefined) {
        const error = { message: failure.message, type: "server_error" };
        reply(failure.status, "application/json", JSON.stringify({ error }));
        return;
      }
    }
    const own =
      /(?:sub-task|Report the word in)[^"]*?((?:one|two|three)\.txt)(?!.*Report the word)/su;
    const file = own.exec(text)?.[1] ?? "one.txt";
    if (reads && !holds) {
      const call = { name: "file_read", arguments: JSON.stringify({ path: file }) };
      answer({ tool_calls: [{ index: 0, id: "c1", type: "function", function: call }] });
      return;
    }
    const words = [...new Set(text.match(/WORD-[A-Z]+/gu) ?? [])];
    answer({
      content:
        words.length > 0
          ? `The files hold these words: ${words.join(", ")}.`
          : "I could not read the file, so I cannot say which word it holds.",
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return sent;
}

async function run(via: string, base: string, goal: string, flags: readonly string[]) {
  let out = "";
  let err = "";
  const sink = (add: (chunk: string) => void) => ({
    write: (chunk: string) => {
      add(chunk);
      return true;
    },
  });
  const code = await runSocietyRunSubcommand(
    ["--goal", goal, "--model", "gateway:m", "--json", ...flags],
    {
      stdout: sink((chunk) => {
        out += chunk;
      }),
      stderr: sink((chunk) => {
        err += chunk;
      }),
      env: {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_BRAIN_DIR: home,
        ...(via === "gateway"
          ? { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: base }
          : { OMEGA_MODEL_BASE_URL: base }),
      },
      resolveModel: resolveSocietyModel,
      workspaceRoot: home,
      isTty: false,
      confirm: async () => false,
    },
  );
  return { code, out, err, report: JSON.parse(out) as SocietyRunReport };
}

const boom: Failure = { status: 500, message: "Internal Server Error" };
const sides = ["own server", "gateway"];

describe("omega society run --route elastic: a stray HTTP 500", { timeout: 90_000 }, () => {
  it.each(
    sides.flatMap((via) =>
      ([1, 3] as const).flatMap((parts) =>
        (["T", "R"] as const).flatMap((sort) =>
          (parts === 1 ? [1] : [1, 3]).map((times) => ({ via, parts, sort, times })),
        ),
      ),
    ),
  )("does not take the tools from the member: %j", async ({ via, parts, sort, times }) => {
    const sent = await serving(
      parts,
      (kind, nth) => (kind === sort && nth <= times ? boom : undefined),
      async (base) => {
        const { code, out, err, report } = await run(via, base, GOAL[parts], [
          "--route",
          "elastic",
        ]);
        expect(code, `${out}${err}`).toBe(0);
        expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
        for (const name of FILES.slice(0, parts)) expect(report.result).toContain(WORDS[name]);
        expect(report).not.toHaveProperty("note");
      },
    );
    expect(sent.filter((one) => one.endsWith("!"))).toHaveLength(times);
    expect(sent).not.toContain("n");
  });

  it.each([
    ["own server", "T", ["T!", "T!", "n"]],
    ["gateway", "T", ["T!", "T!", "n"]],
    ["own server", "R", ["T", "R!", "R!", "n"]],
    ["gateway", "R", ["T", "R!", "T", "R!", "n"]],
  ] as const)(
    "control: a server that always answers so still gets its answer without them: %s, %s",
    async (via, sort, expected) => {
      const sent = await serving(
        1,
        (kind) => (kind === sort ? boom : undefined),
        async (base) => {
          // A goal that names no file: without tools the member can do its part.
          const goal = "Compare two rate limiters";
          const { code, out, report } = await run(via, base, goal, ["--route", "elastic"]);
          expect(code, out).toBe(0);
          expect(report.note).toContain("could not read this directory");
          expect(report.note).toContain("Internal Server Error");
        },
      );
      expect(sent).toEqual(expected);
    },
  );
});

describe("omega society run: a file that is too long for the model", { timeout: 90_000 }, () => {
  const tooLong: Failure = {
    status: 400,
    message: "This model's maximum context length is 4096 tokens",
  };

  it.each([
    { via: "own server", route: "fixed" },
    { via: "own server", route: "tree" },
    { via: "own server", route: "elastic" },
    { via: "gateway", route: "elastic" },
  ])("is not a refusal of tools, and the run says what it was: %j", async ({ via, route }) => {
    await writeFile(path.join(home, "one.txt"), `WORD-ALPHA ${"x".repeat(40_000)}\n`);
    const parts = route === "elastic" ? 3 : 1;
    const sent = await serving(
      parts,
      (_kind, _nth, chars) => (chars > 30_000 ? tooLong : undefined),
      async (base) => {
        const { code, out, err, report } = await run(via, base, GOAL[parts], ["--route", route]);
        expect(code, `${out}${err}`).toBe(0);
        expect(report.deliverable).toBe(true);
        if (route === "elastic") {
          expect(report.result).toContain("WORD-BETA");
          expect(report.result).toContain("WORD-GAMMA");
        }
        expect(report.note).toContain("too long for the model");
        expect(report.note).toContain("maximum context length is 4096 tokens");
      },
    );
    expect(sent).toContain("R!");
  });
});
