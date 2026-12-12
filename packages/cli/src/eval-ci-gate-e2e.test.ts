import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseJunitXml } from "./junit-xml.test-helper.js";

const gate = "--fail-on-regression";
const syntheticKey = "sk-synthetic-eval-ci-gate-0000000000";
const judgeReason = "Output contained 0/1 expected text fragment(s). Missing expected text: \"Approved\".";
const providerError = "Synthetic credential refusal";
const turnError = "Synthetic second-turn refusal";
const judge = (text: string) => ({ id: "required-fragment", kind: "output.contains", params: { text } });
const echoArgs = (suite = "omega.eval.json") => ["eval", "--spec", "omega.agent.json", "--suite", suite, "--provider", "echo"];
const remoteArgs = (baseUrl: string) => ["eval", "--spec", "omega.remote.json", "--suite", "omega.eval.json",
  "--provider", "chat-completions", "--base-url", baseUrl, "--model", "fake-1"];

describe("omega eval CI gate end to end", { timeout: 30_000 }, () => {
  let tmp: string;
  let originalCwd: string;
  const servers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await import("./index.js");
  }, 240_000);

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-ci-gate-"));
    process.chdir(tmp);
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OMEGA_MODEL_BASE_URL", "");
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega"));
    const agent = { id: "release-desk", name: "Release desk", instructions: "Answer." };
    await writeFile("omega.agent.json", JSON.stringify({ ...agent, model: "echo" }));
    await writeFile("omega.remote.json", JSON.stringify({ ...agent, model: "omega-gateway" }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    while (servers.length > 0) await servers.pop()!();
    await rm(tmp, { recursive: true, force: true });
  });

  async function model(handler: (body: string, request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
    const server = createServer(async (request, response) => handler(await readBody(request), request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  it("exits 0 with the gate when every echo case passes", async () => {
    await writeSuite([{ id: "one", input: "First prompt", judges: [judge("Echo")] }, { id: "two", input: "Second prompt", judges: [judge("Echo")] }]);
    const result = await runCli([...echoArgs(), gate]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Result: passed (2/2 cases");
  });

  it("exits 1 with the gate for a judged failure", async () => {
    await writeSuite([{ id: "missing-fragment", input: "First prompt", judges: [judge("Approved")] }]);
    const result = await runCli([...echoArgs(), gate]);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^- missing-fragment: failed .*; failed: required-fragment$/mu);
  });

  it.each([
    { flags: [gate], mode: "with the gate", code: 3 },
    { flags: [], mode: "without the gate", code: 1 }
  ])("exits $code $mode when every case errors", async ({ flags, code }) => {
    await writeSuite(["one", "two"].map((id) => ({ id, input: `Prompt ${id}`, judges: [judge("Approved")] })));
    const baseUrl = await model((_body, _request, response) => refuse(response, providerError));
    const result = await runCli([...remoteArgs(baseUrl), ...flags]);
    expect(result.code).toBe(code);
    expect(result.stdout).toContain("Result: errored (the model call failed for all 2 cases, so none was judged)");
    expect(result.stdout).toContain(providerError);
    expect(result.stdout).toContain(`Set OMEGA_MODEL_API_KEY to a key that ${hostOf(baseUrl)} accepts`);
  });

  it("exits 1 for mixed outcomes and writes ordered JUnit results with the echoed key masked", async () => {
    await writeSuite([
      { id: "z-refusal", input: "Reject this request", judges: [judge("Approved")] },
      { id: "a-failure", input: "Judge this request", judges: [judge("Approved")] },
      { id: "m-pass", input: "Approve this request", judges: [judge("Approved")] }
    ]);
    vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
    const receivedKeys: string[] = [];
    const baseUrl = await model((body, request, response) => {
      const input = userInput(body);
      if (input === "Reject this request") {
        const bearer = (request.headers.authorization ?? "").replace(/^Bearer /u, "");
        receivedKeys.push(bearer);
        refuse(response, `${providerError}: ${bearer}`);
      } else {
        answer(body, response, input === "Approve this request" ? "Approved" : "Declined");
      }
    });
    const junit = path.join("artifacts", "eval", "mixed.xml");
    const result = await runCli([...remoteArgs(baseUrl), gate, "--junit", junit]);
    expect(result.code).toBe(1);
    expect(receivedKeys).toEqual([syntheticKey]);
    const xml = await readFile(junit, "utf8");
    const report = parseJunitXml(xml);
    expect(report).toMatchObject({ name: "release-gate", tests: 3, failures: 1, errors: 1, skipped: 0 });
    expect(report.cases.map((entry) => entry.name)).toEqual(["z-refusal", "a-failure", "m-pass"]);
    expect(report.cases[0]?.error).toEqual({ type: "errored", message: expect.stringContaining(providerError) });
    expect(report.cases[1]?.failure).toEqual({ type: "failed", message: expect.stringContaining(`required-fragment: ${judgeReason}`) });
    expect(report.cases[2]).toEqual({ name: "m-pass", classname: "release-gate" });
    expect(xml).not.toContain(syntheticKey);
  });

  it.each([
    { flags: [gate], mode: "with the gate", code: 2 },
    { flags: [], mode: "without the gate", code: 1 }
  ])("exits $code $mode for an unreadable suite", async ({ flags, code }) => {
    const result = await runCli([...echoArgs("absent-suite.json"), ...flags]);
    expect(result.code).toBe(code);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("absent-suite.json");
  });

  it("exits 2 and diagnoses an unknown option alongside the gate", async () => {
    const result = await runCli([...echoArgs(), gate, "--not-an-eval-option"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("omega eval: unknown flag --not-an-eval-option");
    expect(result.stderr).not.toContain(`unknown flag ${gate}`);
  });

  it("exits 2 and reports an unwritable JUnit path on stderr", async () => {
    await writeSuite([{ id: "one", input: "First prompt", judges: [judge("Echo")] }]);
    await writeFile("report-blocker", "regular file");
    const junit = path.join("report-blocker", "eval.xml");
    const result = await runCli([...echoArgs(), gate, "--junit", junit]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("Result: passed (1/1 cases");
    expect(result.stderr.trim().split("\n")).toEqual([expect.stringContaining(`--junit could not write ${junit}`)]);
    expect(await readFile("report-blocker", "utf8")).toBe("regular file");
  });

  const conversation = {
    id: "reconversation",
    turns: [{ input: "First turn" }, { input: "Second turn" }, { input: "Third turn" }],
    judges: [judge("Approved")]
  };

  async function conversationModel() {
    const inputs: string[] = [];
    const baseUrl = await model((body, _request, response) => {
      const input = userInput(body);
      inputs.push(input);
      if (inputs.length === 2) refuse(response, turnError);
      else answer(body, response, inputs.length === 1 ? "Declined" : "Approved");
    });
    return { baseUrl, inputs };
  }

  it("exits 3 and uses the second turn error in case JSON and JUnit despite a failed first-turn judge", async () => {
    await writeSuite([conversation]);
    const { baseUrl, inputs } = await conversationModel();
    const junit = "conversation.xml";
    const result = await runCli([...remoteArgs(baseUrl), gate, "--junit", junit, "--json"]);
    expect(result.code).toBe(3);
    expect(inputs).toEqual(["First turn", "Second turn", "Third turn"]);
    const summary = JSON.parse(result.stdout);
    expect(summary).toMatchObject({ status: "errored", passedCases: 0, failedCases: 0, erroredCases: 1 });
    expect(summary.cases).toHaveLength(1);
    expect(summary.cases[0]).toMatchObject({
      id: conversation.id,
      status: "errored",
      error: expect.stringContaining(turnError),
      turns: [
        { turn: 1, passed: false, judges: [{ id: "required-fragment", passed: false, reason: judgeReason }] },
        { turn: 2, passed: false, error: expect.stringContaining(turnError) },
        { turn: 3, passed: true }
      ]
    });
    expect(summary.cases[0].error).toBe(summary.cases[0].turns[1].error);
    const report = parseJunitXml(await readFile(junit, "utf8"));
    expect(report).toMatchObject({ tests: 1, failures: 0, errors: 1 });
    expect(report.cases[0]).toMatchObject({ name: conversation.id, error: { type: "errored", message: `turn 2 of 3: ${summary.cases[0].error}` } });
  });

  it("locates the errored conversation turn on its text case line alongside a passing case", async () => {
    await writeSuite([conversation, { id: "peer", input: "Peer prompt", judges: [judge("Approved")] }]);
    const { baseUrl, inputs } = await conversationModel();
    const result = await runCli([...remoteArgs(baseUrl), gate]);
    expect(result.code).toBe(3);
    expect(inputs).toEqual(["First turn", "Second turn", "Third turn", "Peer prompt"]);
    expect(result.stdout).toMatch(/^- reconversation: errored at turn 2 of 3 trace=[^;\s]+;/mu);
    expect(result.stdout).toMatch(/^- peer: passed /mu);
  });

  it("writes a JUnit file with JSON as the sole stdout payload", async () => {
    await writeSuite([{ id: "one", input: "First prompt", judges: [judge("Echo")] }]);
    const junit = "json-mode.xml";
    const result = await runCli([...echoArgs(), "--junit", junit, "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "passed", passedCases: 1 });
    const report = parseJunitXml(await readFile(junit, "utf8"));
    expect(report).toMatchObject({ name: "release-gate", tests: 1, failures: 0, errors: 0, cases: [{ name: "one" }] });
  });

  it("exits 3 when every one of 3 repeats errors, and the text, JSON and JUnit all read errored with no judge failed", async () => {
    await writeSuite([{ id: "refused", input: "Prompt refused", judges: [judge("Approved")] }]);
    let requests = 0;
    const baseUrl = await model((_body, _request, response) => { requests += 1; refuse(response, providerError); });
    const junit = "repeats-errored.xml";
    const text = await runCli([...remoteArgs(baseUrl), gate, "--repeats", "3", "--junit", junit]);
    expect(text.code).toBe(3);
    expect(requests).toBe(3);
    const lines = text.stdout.split("\n");
    expect(lines).toContain("Result: errored (the model call failed for all 1 cases, so none was judged)");
    expect(lines.filter((line) => line.startsWith("Result: "))).toHaveLength(1);
    expect(text.stdout).toMatch(/^- refused: errored; the model call failed, so none was judged$/mu);
    expect(text.stdout).toMatch(new RegExp(`^Error: .*${providerError}.* \\(1 of 1 cases\\)$`, "mu"));
    expect(text.stdout).not.toContain("failed: required-fragment");
    expect(text.stdout).not.toMatch(/^- refused: failed/mu);
    const report = parseJunitXml(await readFile(junit, "utf8"));
    expect(report).toMatchObject({ tests: 1, failures: 0, errors: 1 });
    expect(report.cases[0]?.error).toEqual({ type: "errored", message: expect.stringContaining(providerError) });
    const json = await runCli([...remoteArgs(baseUrl), gate, "--repeats", "3", "--json"]);
    expect(json.code).toBe(3);
    const summary = JSON.parse(json.stdout);
    expect(summary).toMatchObject({ status: "errored", passedCases: 0, failedCases: 0, erroredCases: 1 });
    expect(summary.cases[0]).toMatchObject({ id: "refused", status: "errored", error: expect.stringContaining(providerError) });
    expect(summary.cases[0].judges.map((entry: Record<string, unknown>) => [entry.passed, entry.skipped, entry.score])).toEqual([[null, true, null]]);
  });

  it("exits 1 when one of 3 repeats errors and the others fail by judge, and the text, JSON and JUnit all read failed on the judged runs", async () => {
    await writeSuite([{ id: "mixed", input: "Judge this request", judges: [judge("Approved")] }]);
    let requests = 0;
    const baseUrl = await model((body, _request, response) => {
      requests += 1;
      if (requests % 3 === 1) refuse(response, providerError);
      else answer(body, response, "Declined");
    });
    const junit = "repeats-mixed.xml";
    const text = await runCli([...remoteArgs(baseUrl), gate, "--repeats", "3", "--junit", junit]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("Result: failed (0/1 cases, score 0.000)");
    expect(text.stdout).toMatch(/^- mixed: failed score=0\.000 trace=\S+; failed: required-fragment; errored; runs passed 0\/3, score stddev 0\.000$/mu);
    const report = parseJunitXml(await readFile(junit, "utf8"));
    expect(report).toMatchObject({ tests: 1, failures: 1, errors: 0 });
    expect(report.cases[0]?.failure).toEqual({ type: "failed", message: `required-fragment: ${judgeReason} (runs passed 0/3)` });
    const json = await runCli([...remoteArgs(baseUrl), gate, "--repeats", "3", "--json"]);
    expect(json.code).toBe(1);
    const summary = JSON.parse(json.stdout);
    expect(summary).toMatchObject({ status: "failed", passedCases: 0, failedCases: 1, erroredCases: 0 });
    expect(summary.cases[0]).toMatchObject({ id: "mixed", status: "failed", passed: false });
  });

  it.each([
    { spec: "omega.remote.json", providerId: [], id: "omega-gateway" },
    { spec: "omega.agent.json", providerId: ["--provider-id", "echo"], id: "echo" }
  ])("names the chat-completions route and model on the Provider line for provider id $id", async ({ spec, providerId, id }) => {
    await writeSuite([{ id: "one", input: "First prompt", judges: [judge("Approved")] }]);
    const baseUrl = await model((body, _request, response) => answer(body, response, "Approved"));
    const result = await runCli(["eval", "--spec", spec, "--suite", "omega.eval.json", "--provider", "chat-completions",
      "--base-url", baseUrl, "--model", "fake-1", ...providerId, gate]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^Provider: chat-completions \\(model fake-1, provider id ${id}\\)$`, "mu"));
    expect(result.stdout).not.toMatch(/^Provider: echo$/mu);
  });
});

async function writeSuite(cases: object[]): Promise<void> {
  await writeFile("omega.eval.json", JSON.stringify({ id: "release-gate", cases }));
}

function answer(body: string, response: ServerResponse, text: string): void {
  const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
    response.end("data: [DONE]\n\n");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }));
}

function refuse(response: ServerResponse, message: string): void {
  response.writeHead(401, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message } }));
}

function userInput(body: string): string {
  const { messages } = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
  return messages.reverse().find((message) => message.role === "user")?.content ?? "";
}

function hostOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    // The bin uses runMain to translate usage errors; the exported main dispatch leaves them as exceptions.
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
