import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  createOmegaWorkerRuntimeContract,
  createOmegaWorkerRuntimeEventStreamParser,
  evaluateOmegaWorkerRuntimeSession,
  omegaWorkerRuntimeContractToJson,
  omegaWorkerRuntimeEventToJson,
  parseOmegaWorkerRuntimeContract,
  parseOmegaWorkerRuntimeSession,
  runOmegaWorkerRuntimeSession
} from "./index.js";

describe("parseOmegaWorkerRuntimeContract", () => {
  it("accepts the aliases and trims, and an unknown mode or delivery falls back to the defaults", () => {
    const parsed = parseOmegaWorkerRuntimeContract({
      id: " rt-1 ", command: " node ", args: ["a", 3, " b "], mode: "teleport", taskDelivery: "carrier-pigeon",
      env: "HOME", secrets: ["TOKEN", "TOKEN"], tools: ["file_read"], capabilities: "shell",
      supportsStreaming: "yes", supportsResume: true, metadata: { k: 1 }
    });
    expect(parsed.runtimeId).toBe("rt-1");
    expect(parsed.command).toBe("node");
    expect(parsed.args).toEqual(["a", "b"]);
    expect(parsed.mode).toBe("stdio_process");
    expect(parsed.taskDelivery).toBe("stdin");
    expect(parsed.envVarRefs).toEqual(["HOME"]);
    expect(parsed.secretRefs).toEqual(["TOKEN"]);
    expect(parsed.toolRefs).toEqual(["file_read"]);
    expect(parsed.capabilityRefs).toEqual(["shell"]);
    expect(parsed.supportsStreaming).toBe(true); // a non-boolean falls back to the default
    expect(parsed.supportsResume).toBe(true);
    expect(parsed.metadata).toEqual({ k: 1 });
  });

  it("keeps valid modes and deliveries", () => {
    const parsed = parseOmegaWorkerRuntimeContract({ command: "x", mode: "server_bridge", taskDelivery: "args", taskArgFlag: "--task" });
    expect([parsed.mode, parsed.taskDelivery, parsed.taskArgFlag]).toEqual(["server_bridge", "args", "--task"]);
  });

  it("rejects non-objects, a foreign protocol and a missing command", () => {
    expect(() => parseOmegaWorkerRuntimeContract("nope")).toThrow(/must be an object/);
    expect(() => parseOmegaWorkerRuntimeContract(null)).toThrow(/must be an object/);
    expect(() => parseOmegaWorkerRuntimeContract({ protocol: "other/v9", command: "x" })).toThrow(/Unsupported worker runtime contract protocol/);
    expect(() => parseOmegaWorkerRuntimeContract({})).toThrow(/command/);
  });

  it("round-trips through its JSON form", () => {
    const contract = createOmegaWorkerRuntimeContract({ command: "node", args: ["w.js"], eventPrefixes: ["EV"] });
    const back = parseOmegaWorkerRuntimeContract(omegaWorkerRuntimeContractToJson(contract));
    expect(back.fingerprint).toBe(contract.fingerprint);
  });
});

describe("parseOmegaWorkerRuntimeSession", () => {
  it("rejects anything that is not a session object", () => {
    expect(() => parseOmegaWorkerRuntimeSession({ protocol: "omega-worker-runtime-session/v0" })).toThrow(/omega-worker-runtime-session\/v0/);
    expect(() => parseOmegaWorkerRuntimeSession(42)).toThrow();
  });
});

describe("worker runtime event stream parser", () => {
  const feed = async (chunks: [("stdout" | "stderr"), string][], opts: Parameters<typeof createOmegaWorkerRuntimeEventStreamParser>[0] = { prefixes: ["EV"] }) => {
    const parser = createOmegaWorkerRuntimeEventStreamParser(opts);
    for (const [source, chunk] of chunks) await parser.onChunk(source, chunk);
    await parser.close();
    return parser;
  };

  it("joins a payload split across chunks, takes `PREFIX:` and `PREFIX {` forms, flushes an unterminated tail on close", async () => {
    const p = await feed([
      ["stdout", 'EV {"kind":"progress","cont'], ["stdout", 'ent":"half"}\r\nEV: {"kind":"result","content":"done"}\n'],
      ["stdout", 'EV {"kind":"question","content":"tail without newline"}']
    ]);
    expect(p.errors).toEqual([]);
    expect(p.events.map((e) => e.kind)).toEqual(["progress", "result", "question"]);
    expect(p.events.map((e) => e.source)).toEqual(["stdout", "stdout", "stdout"]);
    expect(p.events[0]!.lineNumber).toBe(1);
    expect(p.events[2]!.lineNumber).toBe(3);
    expect(omegaWorkerRuntimeEventToJson(p.events[1]!)).toMatchObject({ kind: "result" });
  });

  it("ignores lookalike prefixes and plain output, and reports bad JSON and non-object payloads with their line", async () => {
    const p = await feed([["stderr", 'EVIL {"kind":"x"}\nhello\nEV {broken\nEV [1,2]\nEV {"kind":"progress"}\n']]);
    expect(p.events).toHaveLength(1);
    expect(p.events[0]!.source).toBe("stderr");
    expect(p.errors.map((e) => [e.lineNumber, e.reason])).toEqual([
      [3, expect.stringMatching(/JSON/i)],
      [4, "payload must be a JSON object"]
    ]);
    expect(p.errors[0]!.linePreview).toBe("EV {broken");
  });

  it("enforces the event cap with an error per overflow line, and calls onEvent in order", async () => {
    const seen: string[] = [];
    const p = await feed(
      [["stdout", 'EV {"kind":"progress"}\nEV {"kind":"result"}\nEV {"kind":"progress"}\n']],
      { prefixes: ["EV"], maxEvents: 2, onEvent: async (e) => { seen.push(e.kind); } }
    );
    expect(p.events.map((e) => e.kind)).toEqual(["progress", "result"]);
    expect(seen).toEqual(["progress", "result"]);
    expect(p.errors).toHaveLength(1);
    expect(p.errors[0]!.reason).toContain("event limit exceeded (2)");
  });
});

describe("runOmegaWorkerRuntimeSession with a real process", () => {
  it("delivers the task as an argument and reports a failing exit as a blocking evaluation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-wr-parse-"));
    try {
      const contract = createOmegaWorkerRuntimeContract({
        command: process.execPath, taskDelivery: "args", taskArgFlag: "--task", eventPrefixes: ["EV"],
        args: ["-e", "const i=process.argv.indexOf('--task');console.log('EV '+JSON.stringify({kind:'progress',content:'got '+process.argv[i+1]}));process.exit(3)", "--"]
      });
      const session = await runOmegaWorkerRuntimeSession(contract, { task: "fix the bug", sandbox: new LocalSandbox(root), sessionId: "s-args" });
      expect(session.status).toBe("failed");
      expect(session.exitCode).toBe(3);
      expect(session.events[0]!.content).toBe("got fix the bug");
      const evaluation = evaluateOmegaWorkerRuntimeSession(session);
      expect(evaluation.status).toBe("failed");
      const kinds = evaluation.findings.map((f) => f.id);
      expect(kinds).toContain("worker_runtime_session_not_succeeded");
      expect(kinds).toContain("worker_runtime_missing_result_event");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("a silent worker has no structured events (blocking) and times out as timed_out", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-wr-parse-"));
    try {
      const contract = createOmegaWorkerRuntimeContract({ command: process.execPath, args: ["-e", "setTimeout(()=>{},30000)"], taskDelivery: "none" });
      const session = await runOmegaWorkerRuntimeSession(contract, { task: "x", sandbox: new LocalSandbox(root), timeoutMs: 400 });
      expect(session.status).toBe("timed_out");
      const kinds = evaluateOmegaWorkerRuntimeSession(session, { requireArtifactEvent: true }).findings.map((f) => f.id);
      expect(kinds).toEqual(expect.arrayContaining(["worker_runtime_no_structured_events", "worker_runtime_missing_artifact_event"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
