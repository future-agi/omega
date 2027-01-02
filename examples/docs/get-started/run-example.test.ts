// Regression tests for the CLI diagnostic wrapper: passing either a relative or an absolute
// example path must execute main() once (never once on dynamic import and a second time via
// runExample) and route failures through runExample diagnostics.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MODELS } from "../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUN_EXAMPLE = "examples/docs/get-started/run-example.ts";
const MODEL = MODELS.openai;
const TOOL_LINE = 'tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}';
const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
const USAGE_LINE =
  'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0.0009}';

interface RecordedPost {
  readonly url: string;
  readonly hasToolOutput: boolean;
}

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !/_API_KEY$|^OMEGA_(?!STORE_KEY$)|^OPENAI_BASE_URL$|^NODE_OPTIONS$|^NODE_TEST_CONTEXT$/.test(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  return { ...env, NODE_NO_WARNINGS: "1", ...extra };
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}

async function startMockResponsesServer() {
  const posts: RecordedPost[] = [];
  const toolTurn = vendorReply(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }],
  });
  const answerTurn = vendorReply(MODEL, { id: "02", text: ANSWER });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await readBody(req);
    const parsed = raw ? (JSON.parse(raw) as { stream?: boolean; input?: unknown }) : {};
    const serializedInput = JSON.stringify(parsed.input ?? "");
    const hasToolOutput = serializedInput.includes("sunny, 24 degrees");
    posts.push({ url: req.url ?? "", hasToolOutput });

    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${req.url}` } }));
      return;
    }

    const reply = hasToolOutput ? answerTurn : toolTurn;
    if (parsed.stream) {
      res.writeHead(reply.status ?? 200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const event of reply.sse ?? []) {
        res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
      }
      res.end();
      return;
    }
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.json));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    posts,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose())),
      ),
  };
}

async function runWrapped(args: readonly string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", RUN_EXAMPLE, ...args],
      { cwd: ROOT, env: cleanEnv(env), timeout: 60_000 },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number | null; stdout?: string; stderr?: string };
    return {
      status: failure.code ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

const TARGETS = [
  { name: "hello.ts", rel: "examples/docs/get-started/hello.ts", expectToolLine: true },
  {
    name: "first-real-model.ts",
    rel: "examples/docs/get-started/first-real-model.ts",
    expectToolLine: false,
  },
] as const;

for (const target of TARGETS) {
  for (const mode of ["relative", "absolute"] as const) {
    test(`run-example.ts executes ${target.name} exactly once with ${mode === "absolute" ? "an absolute" : "a relative"} target path`, async (t) => {
      const server = await startMockResponsesServer();
      t.after(() => server.close());

      const targetArg = mode === "absolute" ? resolve(ROOT, target.rel) : target.rel;
      const result = await runWrapped([targetArg, MODEL], {
        OPENAI_API_KEY: "sk-test-loopback",
        OPENAI_BASE_URL: server.baseUrl,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(
        server.posts.length,
        2,
        `expected exactly 2 POSTs (tool turn + answer turn), got ${server.posts.length}`,
      );
      assert.equal(
        server.posts.filter((post) => post.hasToolOutput).length,
        1,
        "expected exactly 1 tool-result continuation",
      );

      const lines = result.stdout.trim().split("\n");
      const answers = lines.filter((line) => line.startsWith("answer: "));
      assert.deepEqual(answers, [`answer: ${ANSWER}`], "expected exactly one answer line");
      if (target.expectToolLine) {
        assert.deepEqual(lines, [TOOL_LINE, `answer: ${ANSWER}`]);
      } else {
        assert.deepEqual(lines, [`answer: ${ANSWER}`, USAGE_LINE]);
      }
    });
  }
}

test("run-example.ts formats errors via runExample when invoked with an absolute target path", async () => {
  const result = await runWrapped([resolve(ROOT, "examples/docs/get-started/hello.ts"), MODEL], {});
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^No API key for openai\. Set OPENAI_API_KEY and run again\./);
  assert.match(result.stderr, /Run with --debug for the full error\.\n$/);
  assert.doesNotMatch(result.stderr, /^\s+at /m, "without --debug, no raw stack trace is printed");
});
