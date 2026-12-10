import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../dist/index.js");
// The core module the CLI loads, by its real path: a preload that imports it shares the CLI's instance.
const core = pathToFileURL(realpathSync(resolve(import.meta.dirname, "../node_modules/@omega/core/dist/index.js"))).href;

// Raise a second SIGINT from inside the write of the interrupted terminal record, while the
// run's teardown is in progress. The kernel delivers a signal sent to the process itself
// before kill() returns, so the outcome depends only on the listeners installed at that point.
const repeatSigintAtTerminalRecord = `
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  const line = String(chunk);
  const result = write(chunk, ...args);
  if (line.includes('"run.finished"') && line.includes('"interrupted"')) process.kill(process.pid, 'SIGINT');
  return result;
};
`;

// Raise a second signal right after the run removes its listener for that signal in the finally, once the
// interrupted record is out: the window before exit in which the default action would kill the run.
function repeatAfterListenerRemoval(repeat: "SIGINT" | "SIGTERM"): string {
  return `
let armed = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  const line = String(chunk);
  if (line.includes('"run.finished"') && line.includes('"interrupted"')) armed = true;
  return write(chunk, ...args);
};
const off = process.off.bind(process);
process.off = function(event, listener) {
  const result = off(event, listener);
  if (armed && event === ${JSON.stringify(repeat)}) { armed = false; process.kill(process.pid, ${JSON.stringify(repeat)}); }
  return result;
};
`;
}

// A stuck teardown: close stops the MCP server process as usual and reports over IPC, but does not
// settle. The optional timer stands in for a live handle; the IPC channel itself is unref'd.
function hangMcpClose(holdHandle = true): string {
  return `
process.channel?.unref();
import(${JSON.stringify(core)}).then(({ McpStdioClient }) => {
  const close = McpStdioClient.prototype.close;
  McpStdioClient.prototype.close = function() {
    void close.call(this);
    ${holdHandle ? "setInterval(() => {}, 60_000);" : ""}
    process.send('closing');
    return new Promise(() => {});
  };
});
`;
}

const ignoreRunAbort = `
import(${JSON.stringify(core)}).then(({ OmegaRuntime }) => {
  const run = OmegaRuntime.prototype.run;
  OmegaRuntime.prototype.run = async function(agent, input, options) {
    options.signal.addEventListener('abort', () => process.send('run abort seen'), { once: true });
    const output = await run.call(this, agent, input, { ...options, signal: undefined });
    process.send('run returned');
    return output;
  };
});
`;

const reportDeadlineClear = `
const set = global.setTimeout;
const clear = global.clearTimeout;
let armed = false;
let deadline;
process.once('SIGINT', () => { armed = true; });
global.setTimeout = function(callback, delay, ...args) {
  const timer = set(callback, delay, ...args);
  if (armed && delay === 2000) {
    deadline = timer;
    armed = false;
    process.send('deadline set');
  }
  return timer;
};
global.clearTimeout = function(timer) {
  clear(timer);
  if (deadline !== undefined && timer === deadline) process.send('deadline cleared');
};
`;

// Break stdout once SIGTERM arrives. This listener runs before the run's own, so every later write throws.
const throwAfterSigterm = `
let armed = false;
process.on('SIGTERM', () => { armed = true; });
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  if (armed) throw new Error('stdout write refused by the test preload');
  return write(chunk, ...args);
};
`;

// A user-scope MCP stdio server that answers the handshake and lists one tool. It records its pid, so
// the test can stop it whatever the run does, and it exits when its stdin ends.
const mcpServer = `
require('node:fs').writeFileSync(process.argv[2], String(process.pid));
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let index = buffer.indexOf('\\n'); index >= 0; index = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() === '') continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const result = message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'held', version: '1.0.0' } }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'noop', description: 'Does nothing.', inputSchema: { type: 'object', properties: {} } }] }
        : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const spec = { id: "signal-test", name: "Signal test", instructions: "Answer the input.", model: "echo", tools: [] };

// The run's shutdown deadline is 2 s, as in chat; this bound leaves room for a loaded host.
const exitBound = 10_000;

interface InterruptOptions {
  readonly preload?: string;
  // Bridge a user-scope MCP stdio server (--mcp config).
  readonly mcp?: boolean;
  // Raise this signal once the hung teardown reports that it has begun.
  readonly repeatAtClose?: "SIGINT" | "SIGTERM";
  readonly finishModelOnAbort?: boolean;
}

// Wait for the child to close, at most `ms`; past that, kill it and report what was observed.
async function exitWithin(child: ChildProcess, closed: Promise<[number | null, NodeJS.Signals | null]>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">(resolve => { timer = setTimeout(() => resolve("deadline"), ms); });
  const first = await Promise.race([closed, deadline]);
  clearTimeout(timer);
  if (first !== "deadline") return { code: first[0], exitSignal: first[1], timedOut: false };
  child.kill("SIGKILL");
  const [code, exitSignal] = await closed;
  return { code, exitSignal, timedOut: true };
}

async function interruptRun(signal: "SIGINT" | "SIGTERM", options: InterruptOptions = {}) {
  const { preload } = options;
  const dir = await mkdtemp(join(tmpdir(), "omega-run-event-signal-"));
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
    // Hold the stream open for the signal or for a test-controlled completion.
    requests++;
    modelRequested(res);
  });
  try {
    await writeFile(join(dir, "agent.json"), JSON.stringify(spec));
    const preloadPath = join(dir, "preload.cjs");
    if (preload !== undefined) await writeFile(preloadPath, preload);
    const pidPath = join(dir, "mcp.pid");
    if (options.mcp === true) {
      await writeFile(join(dir, "mcp-server.cjs"), mcpServer);
      await mkdir(join(dir, "home"), { recursive: true });
      await writeFile(join(dir, "home", "config.json"), JSON.stringify({
        mcpServers: [{ name: "held", command: process.execPath, args: [join(dir, "mcp-server.cjs"), pidPath] }]
      }));
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const args = [cli, "run", "--spec", "agent.json", "--input", "hello", "--backend", "gateway", "--json", "--events"];
    if (options.mcp === true) args.push("--mcp", "config");
    if (preload !== undefined) args.unshift("--require", preloadPath);
    const child = spawn(process.execPath, args, {
      cwd: dir, stdio: preload !== undefined ? ["pipe", "pipe", "pipe", "ipc"] : "pipe", timeout: 45_000, killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH, HOME: dir, OMEGA_HOME: join(dir, "home"), OMEGA_BRAIN_DIR: join(dir, "brain"),
        OMEGA_MODEL: "scripted-model", OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        OMEGA_NO_UPDATE_CHECK: "1", OMEGA_TELEMETRY: "0", NO_COLOR: "1"
      }
    });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>; // both output pipes have drained
    let stdout = "", stderr = "";
    const messages: unknown[] = [];
    child.on("message", message => {
      messages.push(message);
      if (message === "closing" && options.repeatAtClose !== undefined && messages.indexOf("closing") === messages.length - 1) {
        child.kill(options.repeatAtClose);
      }
    });
    child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    try {
      const firstResponse = await Promise.race([midStream, closed.then(([code, sig]) => {
        throw new Error(`run exited before the model request (${code ?? sig}): ${stderr}`);
      })]);
      if (options.finishModelOnAbort === true) {
        child.on("message", message => {
          if (message === "run abort seen") {
            firstResponse.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
          }
        });
      }
      expect(child.kill(signal)).toBe(true);
      const { code, exitSignal, timedOut } = await exitWithin(child, closed, exitBound);
      // One record per line: only the newline that ends the last record is dropped, so a blank line fails the parse.
      const records = (stdout === "" ? [] : (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout).split("\n")).map(line => JSON.parse(line) as Record<string, unknown>);
      // Every line is a protocol record, whatever the test pins about the last one.
      for (const record of records) expect(record.protocol, JSON.stringify(record)).toBe("omega-events/v1");
      return { code, exitSignal, timedOut, records, stdout, stderr, requests, messages };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      const pid = Number(await readFile(pidPath, "utf8").catch(() => ""));
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* The server has exited. */ }
    }
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("piped omega run --json --events", () => {
  it.each([["SIGINT", 130], ["SIGTERM", 143]] as const)("ends with one interrupted result after %s mid-stream", async (signal, expected) => {
    const run = await interruptRun(signal);
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: expected, signal: null });
    expect(run.stdout.endsWith("\n"), run.stderr).toBe(true);
    expect(run.records[0]).toMatchObject({ protocol: "omega-events/v1", type: "run.started" });
    expect(run.records.at(-1)).toMatchObject({ protocol: "omega-events/v1", type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
    expect(run.requests).toBe(1);
  }, 60_000);

  it("exits 130 when a second SIGINT arrives during the interrupted run's teardown", async () => {
    const run = await interruptRun("SIGINT", { preload: repeatSigintAtTerminalRecord });
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 130, signal: null });
    expect(run.records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
  }, 60_000);

  it.each([["SIGINT", 130], ["SIGTERM", 143]] as const)("exits with the interrupt's code when %s follows the listener removal after the terminal record", async (repeat, expected) => {
    const run = await interruptRun(repeat, { preload: repeatAfterListenerRemoval(repeat) });
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: expected, signal: null });
    expect(run.records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
  }, 60_000);

  it.each([
    ["SIGINT", "SIGTERM", 143],
    ["SIGTERM", "SIGINT", 130]
  ] as const)("exits with the second signal's code after %s then %s at listener removal", async (first, repeat, expected) => {
    const run = await interruptRun(first, { preload: repeatAfterListenerRemoval(repeat) });
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: expected, signal: null });
    expect(run.records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
  }, 60_000);

  it("reports one interruption when the run runtime returns normally after SIGINT", async () => {
    const run = await interruptRun("SIGINT", { preload: ignoreRunAbort, finishModelOnAbort: true });
    expect(run.messages).toContain("run returned");
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
    expect(run.records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 130, signal: null });
  }, 60_000);

  it("clears the shutdown deadline when teardown settles after SIGINT", async () => {
    const run = await interruptRun("SIGINT", { preload: reportDeadlineClear });
    expect(run.messages).toContain("deadline set");
    expect(run.messages).toContain("deadline cleared");
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 130, signal: null });
    expect(run.records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
  }, 60_000);

  it("ends with one interrupted result when the stuck MCP close holds no handle after SIGINT", async () => {
    const run = await interruptRun("SIGINT", { preload: hangMcpClose(false), mcp: true });
    expect(run.messages).toContain("closing");
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 130, signal: null });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
    expect(run.records.at(-1)).toMatchObject({ protocol: "omega-events/v1", type: "run.finished", status: "interrupted" });
  }, 60_000);

  it("ends with one interrupted result and exits 130 by the deadline when the MCP close hangs after SIGINT", async () => {
    const run = await interruptRun("SIGINT", { preload: hangMcpClose(), mcp: true });
    expect(run.messages).toContain("closing");
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 130, signal: null });
    expect(run.records.at(-1)).toMatchObject({ protocol: "omega-events/v1", type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
  }, 60_000);

  // Last wins: a second signal during the hung teardown exits at once with its own code, which the
  // deadline (the first signal's code) cannot produce.
  it.each([
    ["SIGINT", "SIGTERM", 143],
    ["SIGTERM", "SIGINT", 130]
  ] as const)("exits at once with the second signal's code after %s then %s while the MCP close hangs", async (first, second, expected) => {
    const run = await interruptRun(first, { preload: hangMcpClose(), mcp: true, repeatAtClose: second });
    expect(run.messages).toContain("closing");
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: expected, signal: null });
    expect(run.records.at(-1)).toMatchObject({ protocol: "omega-events/v1", type: "run.finished", status: "interrupted" });
    expect(run.records.filter(row => row.type === "run.finished")).toHaveLength(1);
  }, 60_000);

  // The terminal record cannot be written here, so only the exit is pinned.
  it("exits 143 without a stdout error when stdout throws after SIGTERM", async () => {
    const run = await interruptRun("SIGTERM", { preload: throwAfterSigterm });
    expect({ code: run.code, signal: run.exitSignal }, run.stderr).toEqual({ code: 143, signal: null });
    expect(run.stderr).not.toContain("stdout write refused by the test preload");
  }, 60_000);
});
