// The quickstart agent. hello-no-key.ts runs it with no key; then the same hello.ts runs on every
// `vendor:model` route, each against that vendor's own wire format, which is what the quickstart's
// provider tabs and the landing page promise. show-trace.ts reads the trace of the no-key run.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MODEL_KEY_ENV, MODELS, routeEnv, type ModelVendor } from "../_shared/models.ts";
import { withReplay } from "../_shared/replay-fetch.ts";
import { replyExchange, vendorEndpoint } from "../_shared/wire-builders.ts";
import { main as noKey, RECORDED } from "./hello-no-key.ts";
import { main as hello } from "./hello.ts";
import { FileTraceSink, type JsonObject, type TraceEvent, type TraceEventKind } from "@future-agi/omega-core";
import { main as showTrace } from "./show-trace.ts";
import { main as mcpStream } from "../integrations/models/im1/openai-mcp-stream-approve-tool.ts";
import { replies as mcpStreamReplies } from "../integrations/models/im1/openai-mcp-stream-replies.ts";

const TOOL_LINE = 'tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}';
const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

test("hello-no-key.ts: the real OpenAI provider code, the tool and the runtime run with no key", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[TOOL_LINE], [`answer: ${ANSWER}`]]);
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
  assert.equal(requests[0]!.view.model, "gpt-6-luna");
  assert.equal(requests[0]!.view.system, "Call get_weather, then answer in one sentence.");
  assert.deepEqual(requests[0]!.view.tools, ["get_weather"]);
  assert.ok(requests[0]!.view.messages.some((m) => m.role === "user" && m.text.includes("Lisbon")));
  // The second call carries the tool's real output: get_weather ran, it was not recorded.
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"city":"Lisbon","forecast":"sunny, 24 degrees"}']);
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 });
});

test("hello.ts with no argument runs on openai:gpt-6-luna", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: RECORDED }, () => hello());
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
});

test("the tool rejects a call that breaks its input schema, and the model sees why", async (t) => {
  t.mock.method(console, "log", () => {});
  const id = MODELS.openai;
  const exchanges = [
    replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { town: "Lisbon" } }] }),
    replyExchange(id, { id: "02", toolCalls: [{ id: "call_02", name: "get_weather", arguments: { city: "Lisbon" } }] }),
    replyExchange(id, { id: "03", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => hello(id));
  assert.deepEqual(result.toolResults.map((r) => r.ok), [false, true]);
  assert.match(requests[1]!.view.toolResults[0]!.output, /city/);
});

const VENDORS = (Object.keys(MODELS) as ModelVendor[]).filter((vendor) => vendor !== "vertex");

for (const vendor of VENDORS) {
  const id = MODELS[vendor];
  test(`hello.ts ${id}: same code, ${vendorEndpoint(id).wire} wire, key from ${MODEL_KEY_ENV[vendor]}`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const keyVar = MODEL_KEY_ENV[vendor];
    const env = { ...routeEnv(vendor), [keyVar]: "placeholder-key" };
    Object.assign(process.env, env);
    t.after(() => {
      for (const name of Object.keys(env)) delete process.env[name];
    });
    const { url, model } = vendorEndpoint(id);
    const exchanges = [
      replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] }, { model, tools: vendorEndpoint(id).wire === "anthropic-messages" ? ["get_weather", "web_search", "web_fetch"] : ["get_weather"] }),
      replyExchange(id, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
    ];
    const { result, requests } = await withReplay({ exchanges }, () => hello(id));

    assert.equal(result.content, ANSWER);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[TOOL_LINE], [`answer: ${ANSWER}`]]);
    assert.equal(requests[0]!.url, url);
    const key = requests[0]!.headers.authorization ?? requests[0]!.headers["x-api-key"] ?? requests[0]!.headers["api-key"];
    assert.equal(key?.replace(/^Bearer /, ""), "<redacted>", `the ${keyVar} value is sent as the credential`);
  });
}

test("OMEGA_TRACE_FILE records the run, and show-trace.ts prints its events in order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-hello-trace-"));
  const file = join(dir, "hello-trace.json");
  process.env.OMEGA_TRACE_FILE = file;
  t.after(() => {
    delete process.env.OMEGA_TRACE_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
  const { result } = await noKey();
  delete process.env.OMEGA_TRACE_FILE;
  log.mock.resetCalls();

  const events = await showTrace(file);
  assert.ok(events.every((event) => event.traceId === result.traceId), "only the newest run is printed");
  assert.deepEqual(events.map((event) => event.kind), [
    "run.started",
    "agent.contract.evaluated",
    "run.checkpointed",
    "model.requested",
    "model.responded",
    "tool.started",
    "tool.finished",
    "model.requested",
    "model.responded",
    "run.finished"
  ]);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  const requested = lines.indexOf("model.requested           turn 0, 1 tool");
  assert.ok(requested >= 0, "the model call counts its one tool");
  assert.ok(lines[requested + 1]?.startsWith("model.responded"), "openai:gpt-6-luna carries no provider default to name");
  assert.ok(lines.includes("tool.started              get_weather"));
});

test("show-trace.ts on an Anthropic run: the server tools are counted apart, and one line names the provider defaults", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const id = MODELS.anthropic;
  const env = { ...routeEnv("anthropic"), [MODEL_KEY_ENV.anthropic]: "placeholder-key" };
  Object.assign(process.env, env);
  const dir = mkdtempSync(join(tmpdir(), "omega-hello-trace-"));
  const file = join(dir, "hello-trace.json");
  process.env.OMEGA_TRACE_FILE = file;
  t.after(() => {
    for (const name of Object.keys(env)) delete process.env[name];
    delete process.env.OMEGA_TRACE_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
  const { model } = vendorEndpoint(id);
  const exchanges = [
    replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] }, { model, tools: ["get_weather", "web_search", "web_fetch"] }),
    replyExchange(id, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
  await withReplay({ exchanges }, () => hello(id));
  delete process.env.OMEGA_TRACE_FILE;
  log.mock.resetCalls();

  await showTrace(file);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  const requested = lines.findIndex((line) => line.startsWith("model.requested"));
  assert.equal(lines[requested], "model.requested           turn 0, 1 tool + 2 server tools");
  assert.equal(lines[requested + 1], "                          Provider defaults: context management, cache 5 min, server tools web_search + web_fetch");
  assert.ok(lines[requested + 2]?.trimStart().startsWith("- Server tools: web_search, web_fetch. Each search is billed per search on top of tokens"));
});

test("show-trace.ts prints a tool approval with the tool, the keys, the decision and the reason", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-trace-"));
  const file = join(dir, "approval-trace.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (kind: TraceEventKind, data: JsonObject, id: string): TraceEvent =>
    ({ id, traceId: "t1", runId: "r1", kind, timestamp: "2026-01-01T00:00:00.000Z", data });
  const sink = new FileTraceSink(file);
  await sink.record(at("tool.approval.requested", { approvalId: "a1", toolName: "mcp:dice/roll", callId: "c1", argumentKeys: ["sides"], reason: "Remote MCP server dice asks to call roll" }, "e1"));
  await sink.record(at("tool.approval.resolved", { approvalId: "a1", toolName: "mcp:dice/roll", callId: "c1", approved: false, reason: "Tool approval is required, but no approval handler is configured." }, "e2"));
  await showTrace(file);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "tool.approval.requested   mcp:dice/roll keys=sides: Remote MCP server dice asks to call roll");
  assert.equal(lines[1], "tool.approval.resolved    mcp:dice/roll denied: Tool approval is required, but no approval handler is configured.");
});

test("show-trace.ts counts the remote MCP calls and denials of each turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-mcp-trace-"));
  const file = join(dir, "mcp-trace.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (kind: TraceEventKind, data: JsonObject, id: string): TraceEvent =>
    ({ id, traceId: "t1", runId: "r1", kind, timestamp: "2026-01-01T00:00:00.000Z", data });
  const sink = new FileTraceSink(file);
  await sink.record(at("model.responded", { turn: 0, hasToolCalls: false, mcpCalls: 2, mcpDenials: 1 }, "e1"));
  await sink.record(at("model.responded", { turn: 1, hasToolCalls: false }, "e2"));
  await sink.record(at("run.finished", { toolResults: 0 }, "e3"));
  await showTrace(file);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "model.responded           answers; 2 remote MCP calls, 1 denied");
  assert.equal(lines[1], "model.responded           answers");
  assert.equal(lines[2], "run.finished              0 tool result(s)");
});

test("with no key, the run fails with the plain no-key message", async (t) => {
  t.mock.method(console, "log", () => {});
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(withReplay("openai/unauthorized", () => hello()), /^Error: No API key for openai\. Set OPENAI_API_KEY and run again\./);
});

// Readers run these four scripts as they are, without the docs preload, and the quickstart says they
// refuse any request that would leave the machine. Each must install the network guard itself (the
// last three through RECORDED from hello-no-key.ts). This file runs under the preload, so each script
// is imported in a child process that has none.
const NO_KEY_SCRIPTS = [
  "hello-no-key.ts",
  "first-real-model-no-key.ts",
  "read-result-no-key.ts",
  "options/omega-spend-budget-policy/what-happens.ts"
];

/** Imports `script` (its main does not run), then tries a non-loopback fetch and socket only if the guard is in. */
function guardProbe(script: string): string {
  return [
    `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL(script, import.meta.url))).href)});`,
    'const { networkGuardInstalled } = await import("@future-agi/omega-core/testing");',
    'const net = await import("node:net");',
    'const refused = async (attempt) => { try { await attempt(); return "sent"; } catch (error) { return error.name; } };',
    "const guarded = networkGuardInstalled();",
    "console.log(JSON.stringify(!guarded ? { guarded } : {",
    "  guarded,",
    '  fetch: await refused(() => fetch("http://203.0.113.1/")),',
    '  socket: await refused(() => new net.Socket().connect(80, "203.0.113.1").destroy())',
    "}));"
  ].join("\n");
}

test("the no-key scripts block the network on their own, without the docs preload", async () => {
  const env: Record<string, string> = { NODE_NO_WARNINGS: "1" };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/(_API_KEY|_TOKEN)$|^OMEGA_(?!STORE_KEY$)|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_TEST_CONTEXT$|^NODE_OPTIONS$/.test(key)) env[key] = value;
  }
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const runs = await Promise.all(
    NO_KEY_SCRIPTS.map((script) =>
      promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", guardProbe(script)], { cwd: root, env, timeout: 60_000 })
    )
  );
  const blocked = { guarded: true, fetch: "NetworkBlockedError", socket: "NetworkBlockedError" };
  assert.deepEqual(
    Object.fromEntries(runs.map(({ stdout }, index) => [NO_KEY_SCRIPTS[index], JSON.parse(stdout)])),
    Object.fromEntries(NO_KEY_SCRIPTS.map((script) => [script, blocked]))
  );
});

test("show-trace.ts names the approval round of a streamed run: how many calls were approved, and that the round was sent non-streamed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-round-trace-"));
  const file = join(dir, "round-trace.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { events } = await mcpStream(mcpStreamReplies().fetchImpl);
  const sink = new FileTraceSink(file);
  for (const event of events) await sink.record(event);
  log.mock.resetCalls();
  await showTrace(file);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  const responded = lines.findIndex((line) => line.startsWith("model.responded"));
  assert.equal(lines[responded], "model.responded           answers; 1 remote MCP call");
  assert.equal(lines[responded + 1], "                          approval round: 1 call approved, sent non-streamed");
  assert.equal(lines.filter((line) => line.includes("approval round")).length, 1);
  assert.ok(!lines.some((line) => line.startsWith("model.stream.")), "streamed chunk events stay out");
});

test("show-trace.ts says which file it read when the file holds no run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-empty-trace-"));
  const file = join(dir, "missing-trace.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = await showTrace(file);
  assert.deepEqual(events, []);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [`No run found in ${file}. Set OMEGA_TRACE_FILE=${file} and run an agent first.`]);
});

// Offline, the example prints the same line `omega run` prints: the network code in words, the troubleshooting link, a
// proxy variable Node ignores, and with --debug a Network line. Spawned as a reader runs it, with a fake key and a
// preload whose fetch fails (nothing leaves the machine).
const OFFLINE_PRELOAD = fileURLToPath(new URL("./offline-preload.ts", import.meta.url));
const NET_DOCS = "https://docs.futureagi.com/help/troubleshooting/model-provider-errors.html#typeerror-fetch-failed";
const OFFLINE_LINE = `Could not reach api.anthropic.com: the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked. Check your network or proxy, then run again. See ${NET_DOCS}.`;
const HINT = "Run with --debug for the full error.";
// Node reads the proxy variables only on 22.21+ and 24+ (nodeReadsProxyVariables in packages/cli/src/model-network-error.ts);
// the unused-proxy line names the fix for the running Node.
const [NODE_MAJOR = 0, NODE_MINOR = 0] = process.versions.node.split(".").map(Number);
const UNUSED_FIX = NODE_MAJOR >= 24 || (NODE_MAJOR === 22 && NODE_MINOR >= 21) ? "run with NODE_USE_ENV_PROXY=1." : "NODE_USE_ENV_PROXY=1 needs Node 22.21 or later.";
const PROXY_URL = "http://user:s3cret@proxy.example:3128";

function runOffline(args: readonly string[], env: Record<string, string> = {}) {
  const clean = { ...process.env };
  for (const name of Object.keys(clean)) if (/_API_KEY$|^OMEGA_(?!STORE_KEY$)|^NODE_OPTIONS$|^NODE_USE_ENV_PROXY$|^(HTTPS?|https?)_(PROXY|proxy)$|^NODE_TEST_CONTEXT$/.test(name)) delete clean[name];
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", OFFLINE_PRELOAD, "examples/docs/get-started/run-example.ts", "examples/docs/get-started/hello.ts", "anthropic:claude-sonnet-4-6", ...args],
    { cwd: root, env: { ...clean, ANTHROPIC_API_KEY: "sk-ant-invalid-r5-walk", ...env }, encoding: "utf8" }
  );
  return { stderr: result.stderr, status: result.status };
}

test("hello.ts offline: the code in words, the See link and the --debug pointer", () => {
  const { stderr, status } = runOffline([]);
  assert.equal(status, 1);
  assert.equal(stderr, `${OFFLINE_LINE} ${HINT}\n`);
});

test("hello.ts offline with HTTPS_PROXY set and not used by Node: the line names it, without its address", () => {
  const { stderr, status } = runOffline([], { HTTPS_PROXY: PROXY_URL });
  assert.equal(status, 1);
  assert.equal(stderr, `${OFFLINE_LINE} HTTPS_PROXY is set but unused: ${UNUSED_FIX} ${HINT}\n`);
  for (const secret of ["s3cret", "proxy.example"]) assert.ok(!stderr.includes(secret), stderr);
});

test("hello.ts offline --debug: a Network line right after the plain line", () => {
  const { stderr, status } = runOffline(["--debug"], { HTTPS_PROXY: PROXY_URL });
  assert.equal(status, 1);
  const lines = stderr.split("\n");
  assert.equal(lines[0], `${OFFLINE_LINE} HTTPS_PROXY is set but unused: ${UNUSED_FIX}`);
  assert.equal(lines[1], "Network: host api.anthropic.com, proxy none (HTTPS_PROXY is set but unused), DNS lookup failed (ENOTFOUND)");
  assert.equal(lines[2], "TypeError: fetch failed");
  for (const secret of ["s3cret", "proxy.example"]) assert.ok(!stderr.includes(secret), stderr);
});

test("hello.ts is self-contained for standalone npm users (no relative or @omega/* imports)", () => {
  const source = readFileSync(new URL("./hello.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["']\.\.?\//, "hello.ts must not import repo-only relative files");
  assert.doesNotMatch(source, /from\s+["']@omega\//, "hello.ts must use published @future-agi/* package names");
  assert.match(source, /await main\(process\.argv\[2\]\)/, "hello.ts runs main() when executed directly");
});
