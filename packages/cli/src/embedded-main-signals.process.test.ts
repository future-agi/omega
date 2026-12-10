import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// The built package entry a program imports `main` from; importing it as a library runs no command by itself.
const entry = pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href;

// A host program that runs one command through `main()` in its own process. It keeps its own SIGINT and
// SIGTERM listeners, answers a listener count over IPC, and reports its beforeExit with the exit code
// `main()` left, so the test sees whether `main()` took over the signals or ended the process itself.
const host = `
import { main } from ${JSON.stringify(entry)};
process.channel.unref();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.send("host " + signal));
process.on("message", message => {
  if (message === "count") process.send({ SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") });
});
let reported = false;
process.on("beforeExit", () => {
  if (reported) return;
  reported = true;
  process.send({ beforeExit: process.exitCode ?? 0 });
});
await main(JSON.parse(process.argv[2]));
process.send("main returned");
`;

const done = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const spec = { id: "embedded-test", name: "Embedded test", instructions: "Answer the input.", model: "echo", tools: [] };
const exitBound = 30_000;

// Run `args` through main() in the host, send it `signal` while the model stream is open, then finish the stream.
async function runEmbedded(args: readonly string[], signal: "SIGINT" | "SIGTERM") {
  const dir = await mkdtemp(join(tmpdir(), "omega-embedded-main-"));
  let modelRequested!: (response: ServerResponse) => void;
  const midStream = new Promise<ServerResponse>(resolve => { modelRequested = resolve; });
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"working "}}]}\n\n');
    // Only the test completes the first stream. Don't hang on an unexpected second.
    if (++requests === 1) modelRequested(res);
    else res.end(done);
  });
  try {
    await writeFile(join(dir, "agent.json"), JSON.stringify(spec));
    await writeFile(join(dir, "host.mjs"), host);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const child = spawn(process.execPath, [join(dir, "host.mjs"), JSON.stringify(args)], {
      cwd: dir, stdio: ["pipe", "pipe", "pipe", "ipc"], timeout: 60_000, killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH, HOME: dir, OMEGA_HOME: join(dir, "home"), OMEGA_BRAIN_DIR: join(dir, "brain"),
        OMEGA_MODEL: "scripted-model", OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        OMEGA_NO_UPDATE_CHECK: "1", OMEGA_TELEMETRY: "0", NO_COLOR: "1"
      }
    });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>; // both output pipes have drained
    let stdout = "", stderr = "";
    const messages: unknown[] = [];
    child.on("message", message => { messages.push(message); });
    child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const beforeClose = <T>(pending: Promise<T>, stage: string): Promise<T> => Promise.race([pending, closed.then(([code, sig]) => {
      throw new Error(`host exited before ${stage} (${code ?? sig}): ${stderr}`);
    })]);
    try {
      child.stdin!.end();
      const response = await beforeClose(midStream, "the model request");
      const counted = once(child, "message");
      child.send("count");
      const [counts] = await beforeClose(counted, "the listener count");
      const seen = once(child, "message");
      expect(child.kill(signal)).toBe(true);
      expect((await beforeClose(seen, "the host's signal listener"))[0]).toBe(`host ${signal}`);
      response.end(done);
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([closed, new Promise<"deadline">(resolve => { timer = setTimeout(() => resolve("deadline"), exitBound); })]);
      clearTimeout(timer);
      if (outcome === "deadline") child.kill("SIGKILL");
      const [code, exitSignal] = outcome === "deadline" ? await closed : outcome;
      return { code, exitSignal, counts, messages, stdout, stderr, requests };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  } finally {
    if (server.listening) {
      const serverClosed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await serverClosed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function lines(stdout: string, stderr: string): Array<Record<string, unknown>> {
  expect(stdout.endsWith("\n"), stderr).toBe(true);
  return stdout.slice(0, -1).split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
}

const run = ["run", "--spec", "agent.json", "--input", "hello", "--backend", "gateway", "--json", "--events"];
const chat = ["chat", "--backend", "gateway", "--no-tui", "--no-learning", "--json"];

// Host variant for failed runs: checks listener counts right after `main()` resolves (or rejects) and reports whether
// `main()` threw, what `process.exitCode` held immediately after, and what `beforeExit` observed.
const failingHost = `
import { main } from ${JSON.stringify(entry)};
process.channel.unref();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.send("host " + signal));
let reported = false;
process.on("beforeExit", () => {
  if (reported) return;
  reported = true;
  process.send({ beforeExit: process.exitCode ?? 0, rawExitCode: process.exitCode });
});
const wrapTryCatch = process.argv[3] === "try-catch";
let caught = false;
if (wrapTryCatch) {
  try {
    await main(JSON.parse(process.argv[2]));
  } catch {
    caught = true;
  }
} else {
  await main(JSON.parse(process.argv[2]));
}
process.send({
  settled: true,
  caught,
  exitCodeAfterMain: process.exitCode,
  counts: { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") }
});
`;

async function runEmbeddedFailure(
  args: readonly string[],
  options?: { readonly wrapTryCatch?: boolean; readonly status?: number; readonly body?: string }
) {
  const dir = await mkdtemp(join(tmpdir(), "omega-embedded-main-fail-"));
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(options?.status ?? 500, { "content-type": "application/json" });
    res.end(options?.body ?? JSON.stringify({ error: { message: "upstream model failure sk-proj-embeddedsecret1234567890abcd" } }));
  });
  try {
    await writeFile(join(dir, "agent.json"), JSON.stringify(spec));
    await writeFile(join(dir, "host.mjs"), failingHost);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const child = spawn(
      process.execPath,
      [join(dir, "host.mjs"), JSON.stringify(args), options?.wrapTryCatch ? "try-catch" : "direct"],
      {
        cwd: dir,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        timeout: 60_000,
        killSignal: "SIGKILL",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          OMEGA_HOME: join(dir, "home"),
          OMEGA_BRAIN_DIR: join(dir, "brain"),
          OMEGA_MODEL: "scripted-model",
          OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OMEGA_NO_UPDATE_CHECK: "1",
          OMEGA_TELEMETRY: "0",
          NO_COLOR: "1"
        }
      }
    );
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
    let stdout = "", stderr = "";
    const messages: unknown[] = [];
    child.on("message", message => { messages.push(message); });
    child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.stdin!.end();
    const [code, exitSignal] = await closed;
    return { code, exitSignal, messages, stdout, stderr };
  } finally {
    if (server.listening) {
      const serverClosed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await serverClosed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("main() embedded in a host process", () => {
  it.each([["SIGINT"], ["SIGTERM"]] as const)("leaves the host's signals and exit to the host for run --events after %s", async signal => {
    const result = await runEmbedded(run, signal);
    expect(result.counts, result.stderr).toEqual({ SIGINT: 1, SIGTERM: 1 });
    expect({ code: result.code, signal: result.exitSignal }, result.stderr).toEqual({ code: 0, signal: null });
    expect(result.messages).toContain("main returned");
    expect(result.messages).toContainEqual({ beforeExit: 0 });
    const records = lines(result.stdout, result.stderr);
    for (const record of records) expect(record.protocol).toBe("omega-events/v1");
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "completed" });
    expect(records.filter(record => record.type === "run.finished")).toHaveLength(1);
    // The model stream still feeds the records of an in-process run.
    expect(records.some(record => record.type === "model.delta"), result.stdout).toBe(true);
  }, 90_000);

  it.each([
    ["chat --json", [...chat, "hello"]],
    ["chat --json --events", [...chat, "--events", "hello"]]
  ] as const)("leaves the host's signals and exit to the host for %s after SIGTERM", async (_name, args) => {
    const result = await runEmbedded(args, "SIGTERM");
    expect(result.counts, result.stderr).toEqual({ SIGINT: 1, SIGTERM: 1 });
    expect({ code: result.code, signal: result.exitSignal }, result.stderr).toEqual({ code: 0, signal: null });
    expect(result.messages).toContain("main returned");
    expect(result.messages).toContainEqual({ beforeExit: 0 });
    expect(result.requests).toBe(1);
    const records = lines(result.stdout, result.stderr);
    if (args.includes("--events")) {
      for (const record of records) expect(record.protocol).toBe("omega-events/v1");
      expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "completed" });
    } else {
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ turn: 1, input: "hello" });
      expect(records[0]).not.toHaveProperty("interrupted");
    }
  }, 90_000);

  it("resolves cleanly with non-zero process.exitCode and masked stderr (no stack trace) when run --events fails", async () => {
    const result = await runEmbeddedFailure(run);
    expect({ code: result.code, signal: result.exitSignal }, result.stderr).toEqual({ code: 1, signal: null });
    expect(result.messages).toContainEqual({
      settled: true,
      caught: false,
      exitCodeAfterMain: 1,
      counts: { SIGINT: 1, SIGTERM: 1 }
    });
    expect(result.messages).toContainEqual({ beforeExit: 1, rawExitCode: 1 });
    expect(result.stderr.trim().length).toBeGreaterThan(0);
    expect(result.stderr).not.toMatch(/\n\s+at\s+/);
    expect(result.stderr).not.toContain("sk-proj-embeddedsecret1234567890abcd");
    const records = lines(result.stdout, result.stderr);
    for (const record of records) expect(record.protocol).toBe("omega-events/v1");
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
    expect(records.filter(record => record.type === "run.finished")).toHaveLength(1);
  }, 90_000);

  it("sets process.exitCode = 1 without throwing when an embedded host wraps a failed run in try/catch", async () => {
    const result = await runEmbeddedFailure(["run", "--spec", "missing.agent.json", "--input", "hello"], { wrapTryCatch: true });
    expect({ code: result.code, signal: result.exitSignal }, result.stderr).toEqual({ code: 1, signal: null });
    expect(result.messages).toContainEqual({
      settled: true,
      caught: false,
      exitCodeAfterMain: 1,
      counts: { SIGINT: 1, SIGTERM: 1 }
    });
    expect(result.messages).toContainEqual({ beforeExit: 1, rawExitCode: 1 });
    expect(result.stderr).toContain("missing.agent.json");
    expect(result.stderr).not.toMatch(/\n\s+at\s+/);
  }, 90_000);

  it("sets process.exitCode = 2 without throwing on an embedded run usage error", async () => {
    const result = await runEmbeddedFailure(["run", "--no-such-flag"]);
    expect({ code: result.code, signal: result.exitSignal }, result.stderr).toEqual({ code: 2, signal: null });
    expect(result.messages).toContainEqual({
      settled: true,
      caught: false,
      exitCodeAfterMain: 2,
      counts: { SIGINT: 1, SIGTERM: 1 }
    });
    expect(result.messages).toContainEqual({ beforeExit: 2, rawExitCode: 2 });
    expect(result.stderr.trim().length).toBeGreaterThan(0);
    expect(result.stderr).not.toMatch(/\n\s+at\s+/);
  }, 90_000);
});
