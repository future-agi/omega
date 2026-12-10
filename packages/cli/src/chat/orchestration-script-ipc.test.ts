/**
 * The paged framing of the orchestration channel: the host-side reader and page writer, and the child driver's side
 * of the same framing. The child driver runs here unconfined, spawned directly by this file with Node's permission
 * flags, so the framing and the probe are checked apart from any OS launcher.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ORCHESTRATION_ENGINE_CHILD_SOURCE, ORCHESTRATION_ENGINE_PROTOCOL } from "./orchestration-script-engine.js";
import {
  ORCHESTRATION_IPC_FROM_CHILD_CAPS,
  ORCHESTRATION_IPC_MAX_LINE_CHARS,
  ORCHESTRATION_IPC_PAGE_CHARS,
  ORCHESTRATION_IPC_TO_CHILD_CAPS,
  OrchestrationIpcError,
  createOrchestrationPageReader,
  createOrchestrationPageWriter,
  orchestrationPageLines,
  type OrchestrationIpcViolation
} from "./orchestration-script-ipc.js";
import { ORCHESTRATION_SCRIPT_BOUNDS, ORCHESTRATION_SCRIPT_MAXIMA } from "./orchestration-script-limits.js";

const page = (fields: Record<string, unknown>): string => JSON.stringify({ op: "page", id: 0, seq: 0, last: true, data: "{}", ...fields });
const smallCaps = { maxMessageChars: 100, maxPages: 3 };

function violationOf(lines: readonly string[], caps = smallCaps): OrchestrationIpcViolation | undefined {
  const reader = createOrchestrationPageReader(caps);
  try {
    for (const line of lines) reader.push(line);
  } catch (error) {
    if (error instanceof OrchestrationIpcError) return error.violation;
    throw error;
  }
  return undefined;
}

describe("orchestration page reader", () => {
  it("reassembles single-page and multi-page messages in id order", () => {
    const reader = createOrchestrationPageReader(ORCHESTRATION_IPC_FROM_CHILD_CAPS);
    expect(reader.push(page({ data: '{"op":"ready"}' }))).toEqual({ complete: { op: "ready" } });
    expect(reader.push(page({ id: 1, seq: 0, last: false, data: '{"a":' }))).toBeUndefined();
    expect(reader.push(page({ id: 1, seq: 1, last: false, data: "[1," }))).toBeUndefined();
    expect(reader.push(page({ id: 1, seq: 2, last: true, data: "2]}" }))).toEqual({ complete: { a: [1, 2] } });
    expect(reader.push(page({ id: 2, data: "null" }))).toEqual({ complete: null });
  });

  it("round-trips text the page writer splits, including a surrogate pair cut across pages", () => {
    const value = { text: "x".repeat(ORCHESTRATION_IPC_PAGE_CHARS - 10) + "\u{1F600}\u0001\"\\" + "y".repeat(ORCHESTRATION_IPC_PAGE_CHARS * 2) };
    const writer = createOrchestrationPageWriter();
    const reader = createOrchestrationPageReader(ORCHESTRATION_IPC_FROM_CHILD_CAPS);
    for (let round = 0; round < 2; round += 1) {
      const lines = writer.lines(JSON.stringify(value));
      expect(lines).toHaveLength(4);
      expect(lines.every((line) => !line.includes("\n") && line.length <= ORCHESTRATION_IPC_MAX_LINE_CHARS)).toBe(true);
      const results = lines.map((line) => reader.push(line));
      expect(results.slice(0, -1)).toEqual([undefined, undefined, undefined]);
      expect(results.at(-1)).toEqual({ complete: value });
    }
  });

  it("pages an empty text as one empty last page and refuses a bad id", () => {
    expect(orchestrationPageLines(4, "")).toEqual(['{"op":"page","id":4,"seq":0,"last":true,"data":""}']);
    expect(() => orchestrationPageLines(-1, "{}")).toThrow(RangeError);
    expect(() => orchestrationPageLines(1.5, "{}")).toThrow(RangeError);
  });

  it("refuses a seq gap", () => {
    expect(violationOf([page({ seq: 1 })])).toBe("seq_gap");
    expect(violationOf([page({ seq: 0, last: false, data: "[" }), page({ seq: 2, data: "]" })])).toBe("seq_gap");
  });

  it("refuses a repeated page", () => {
    expect(violationOf([page({ seq: 0, last: false, data: "[" }), page({ seq: 0, last: false, data: "[" })])).toBe("seq_repeat");
  });

  it("refuses a page of another message inside an open one", () => {
    expect(violationOf([page({ id: 0, last: false, data: "[" }), page({ id: 1, data: "1" })])).toBe("interleaved");
    expect(violationOf([page({ id: 0, last: false, data: "[" }), page({ id: 0, seq: 1, last: false, data: "1" }), page({ id: 5, seq: 0, data: "]" })])).toBe("interleaved");
  });

  it("refuses a page of an unknown message", () => {
    expect(violationOf([page({ id: 1 })])).toBe("unknown_message");
    expect(violationOf([page({ id: 0 }), page({ id: 2 })])).toBe("unknown_message");
  });

  it("refuses a page of a finished message", () => {
    expect(violationOf([page({ id: 0 }), page({ id: 0, seq: 0 })])).toBe("finished_message");
    expect(violationOf([page({ id: 0 }), page({ id: 0, seq: 1 })])).toBe("finished_message");
  });

  it("refuses a message over its character cap", () => {
    expect(violationOf([page({ data: JSON.stringify("x".repeat(99)) })])).toBe("over_chars");
    expect(violationOf([page({ last: false, data: '"' + "x".repeat(60) }), page({ seq: 1, data: "x".repeat(39) + '"' })])).toBe("over_chars");
    expect(violationOf([page({ data: JSON.stringify("x".repeat(98)) })])).toBeUndefined();
  });

  it("refuses a message over its page cap, however small the pages", () => {
    const pages = ["[", "1", "]"].map((data, seq) => page({ seq, last: false, data }));
    expect(violationOf([...pages.slice(0, 2), page({ seq: 2, data: "]" })])).toBeUndefined();
    expect(violationOf([...pages, page({ seq: 3, data: "" })])).toBe("over_pages");
    expect(violationOf(["", "", "", ""].map((data, seq) => page({ seq, last: false, data })))).toBe("over_pages");
  });

  it("refuses a page carrying more than a page of text", () => {
    const big = { maxMessageChars: ORCHESTRATION_IPC_PAGE_CHARS * 4, maxPages: 4 };
    expect(violationOf([page({ data: JSON.stringify("x".repeat(ORCHESTRATION_IPC_PAGE_CHARS - 2)) })], big)).toBeUndefined();
    expect(violationOf([page({ data: JSON.stringify("x".repeat(ORCHESTRATION_IPC_PAGE_CHARS - 1)) })], big)).toBe("page_too_large");
  });

  it("refuses a line over the line cap before parsing it", () => {
    expect(violationOf([page({ data: "" }) + " ".repeat(ORCHESTRATION_IPC_MAX_LINE_CHARS)])).toBe("line_too_long");
  });

  it("refuses unknown fields, missing fields and wrong types", () => {
    expect(violationOf([page({ extra: 1 })])).toBe("unknown_field");
    expect(violationOf(['{"op":"page","id":0,"seq":0,"last":true,"data":"{}","__proto__":{}}'])).toBe("unknown_field");
    expect(violationOf([JSON.stringify({ op: "page", id: 0, seq: 0, data: "{}" })])).toBe("not_a_page");
    expect(violationOf([page({ op: "state" })])).toBe("not_a_page");
    expect(violationOf([page({ id: "0" })])).toBe("not_a_page");
    expect(violationOf([page({ id: -1 })])).toBe("not_a_page");
    expect(violationOf([page({ seq: 0.5 })])).toBe("not_a_page");
    expect(violationOf([page({ last: 1 })])).toBe("not_a_page");
    expect(violationOf([page({ data: 7 })])).toBe("not_a_page");
    expect(violationOf(["[]"])).toBe("not_a_page");
    expect(violationOf(["null"])).toBe("not_a_page");
  });

  it("refuses a line that is not JSON and a reassembled text that is not JSON", () => {
    expect(violationOf(["not json"])).toBe("not_json");
    expect(violationOf([page({ data: "{" })])).toBe("message_not_json");
    expect(violationOf([page({ last: false, data: "{" }), page({ seq: 1, data: "x}" })])).toBe("message_not_json");
  });

  it("refuses a message over its value cap, counting brackets, braces and commas outside strings", () => {
    const caps = { maxMessageChars: 1000, maxPages: 10, maxValues: 5, maxDepth: 3 };
    expect(violationOf([page({ data: "[1,2,3,4,5]" })], caps)).toBeUndefined();
    expect(violationOf([page({ data: "[1,2,3,4,5,6]" })], caps)).toBe("message_too_complex");
    expect(violationOf([page({ data: "[{},{},[]]" })], caps)).toBe("message_too_complex");
    expect(violationOf([page({ data: JSON.stringify(["[[[{{{,,,", 'a\\"[,{']) })], caps)).toBeUndefined();
    expect(violationOf([page({ last: false, data: '["a\\' }), page({ seq: 1, data: '"[,[,[,[,"]' })], caps)).toBeUndefined();
    expect(violationOf([page({ last: false, data: '["a\\' }), page({ seq: 1, last: false, data: "" }), page({ seq: 2, data: '"[,[,[,[,"]' })], caps)).toBeUndefined();
    expect(violationOf([page({ last: false, data: '["a\\\\' }), page({ seq: 1, data: '",[0,[0,[0]]]]' })], caps)).toBe("message_too_complex");
  });

  it("refuses a message nested deeper than its depth cap", () => {
    const caps = { maxMessageChars: 1000, maxPages: 10, maxValues: 100, maxDepth: 3 };
    expect(violationOf([page({ data: "[[[1]],[[2]]]" })], caps)).toBeUndefined();
    expect(violationOf([page({ data: "[[[[1]]]]" })], caps)).toBe("message_too_complex");
    expect(violationOf([page({ data: '{"a":{"b":{"c":{}}}}' })], caps)).toBe("message_too_complex");
    expect(violationOf([page({ data: JSON.stringify(["[[[[[[", "]]]]]]"]) })], caps)).toBeUndefined();
  });

  it("refuses a message over its byte cap, a page with a character above U+00FF counting two bytes a character", () => {
    const caps = { maxMessageChars: 1000, maxPages: 3, maxMessageBytes: 100 };
    expect(violationOf([page({ data: JSON.stringify("x".repeat(98)) })], caps)).toBeUndefined();
    expect(violationOf([page({ data: JSON.stringify("\u00ff".repeat(98)) })], caps)).toBeUndefined();
    expect(violationOf([page({ data: JSON.stringify("\u4e00".repeat(48)) })], caps)).toBeUndefined();
    expect(violationOf([page({ data: JSON.stringify("\u4e00".repeat(49)) })], caps)).toBe("over_bytes");
    expect(violationOf([page({ last: false, data: '"' + "x".repeat(59) }), page({ seq: 1, data: "\u4e00" + "x".repeat(19) + '"' })], caps)).toBe("over_bytes");
  });

  it("counts all code units at the widest page's width for the byte cap", () => {
    const caps = { maxMessageChars: 100, maxPages: 3, maxMessageBytes: 12 };
    const narrow = page({ last: false, data: '"abcd' });
    const wide = page({ last: false, data: '"\u0100' });
    expect(violationOf([narrow, page({ seq: 1, data: '"' })], caps)).toBeUndefined();
    expect(violationOf([narrow, page({ seq: 1, data: '\u0100"' })], caps)).toBe("over_bytes");
    expect(violationOf([wide, page({ seq: 1, data: 'abc"' })], caps)).toBeUndefined();
    expect(violationOf([wide, page({ seq: 1, data: 'abcd"' })], caps)).toBe("over_bytes");
  });

  it("refuses a nested or flat message from the child under its character cap before parsing it", () => {
    const refused = (text: string): OrchestrationIpcViolation | undefined => violationOf(orchestrationPageLines(0, text), ORCHESTRATION_IPC_FROM_CHILD_CAPS);
    expect(refused("[".repeat(512 * 1024) + "]".repeat(512 * 1024))).toBe("message_too_complex");
    expect(refused("[" + "0,".repeat(400_000) + "0]")).toBe("message_too_complex");
    expect(refused("[" + "{},".repeat(300_000) + "{}]")).toBe("message_too_complex");
    expect(refused(JSON.stringify(["[".repeat(1024 * 1024)]))).toBeUndefined();
  });

  it("stays failed after the first violation", () => {
    const reader = createOrchestrationPageReader(smallCaps);
    expect(() => reader.push(page({ id: 3 }))).toThrow(OrchestrationIpcError);
    expect(() => reader.push(page({ id: 0 }))).toThrow(/failed earlier/u);
  });
});

describe("orchestration page caps", () => {
  const B = ORCHESTRATION_SCRIPT_BOUNDS;
  const escaped = "\u0001";

  it("fit a state with every bound reached in plain text and the maxAgents ceiling of requests", () => {
    const request = JSON.stringify({ i: 999, agent: "a".repeat(64), prompt: "p".repeat(B.promptBytes), key: "k".repeat(B.keyChars), label: "l".repeat(B.labelChars), occ: 999 });
    const line = JSON.stringify("x".repeat(B.logLineChars));
    const state = ORCHESTRATION_SCRIPT_MAXIMA.maxAgents * (request.length + 1) + B.logLines * (line.length + 1) + B.finalValueBytes + 256;
    expect(state).toBeLessThanOrEqual(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageChars);
  });

  it("fit every log line and the final value fully escaped with 256 maximal escaped requests", () => {
    const request = JSON.stringify({ i: 999, agent: "a".repeat(64), prompt: escaped.repeat(B.promptBytes), key: escaped.repeat(B.keyChars), label: escaped.repeat(B.labelChars), occ: 999 });
    const line = JSON.stringify(escaped.repeat(B.logLineChars));
    const state = 256 * (request.length + 1) + B.logLines * (line.length + 1) + B.finalValueBytes + 256;
    expect(state).toBeLessThanOrEqual(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageChars);
    expect(Math.ceil(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageChars / ORCHESTRATION_IPC_PAGE_CHARS)).toBeLessThanOrEqual(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxPages);
  });

  it("fit the values and depth of a state with every request, every log line and a final value of empty arrays", () => {
    const caps = ORCHESTRATION_IPC_FROM_CHILD_CAPS;
    const requests = Array.from({ length: ORCHESTRATION_SCRIPT_MAXIMA.maxAgents }, (_, i) => ({ i, agent: "researcher", prompt: "p", key: "k", label: "l", occ: 0 }));
    const empties = Math.floor((B.finalValueBytes - 1) / 3);
    const result = "[" + "[],".repeat(empties - 1) + "[]]";
    expect(result.length).toBeLessThanOrEqual(B.finalValueBytes);
    const text = '{"op":"state","state":{"status":"done","requests":' + JSON.stringify(requests) + ',"logs":' + JSON.stringify(Array.from({ length: B.logLines }, () => "")) + ',"result":' + result + "}}";
    expect(violationOf(orchestrationPageLines(0, text), caps)).toBeUndefined();
    const deep = (levels: number): string => '{"op":"state","state":{"status":"done","requests":[],"logs":[],"result":' + "[".repeat(levels) + "]".repeat(levels) + "}}";
    expect(violationOf(orchestrationPageLines(0, deep(caps.maxDepth! - 2)), caps)).toBeUndefined();
    expect(violationOf(orchestrationPageLines(0, deep(caps.maxDepth! - 1)), caps)).toBe("message_too_complex");
  });

  it("fit a plain-text state with the maxAgents ceiling of prompts above U+00FF in the byte cap", () => {
    const request = JSON.stringify({ i: 999, agent: "a".repeat(64), prompt: "\u4e00".repeat(B.promptBytes), key: "k".repeat(B.keyChars), label: "l".repeat(B.labelChars), occ: 999 });
    const state = ORCHESTRATION_SCRIPT_MAXIMA.maxAgents * (request.length + 1) + 256;
    expect(2 * state).toBeLessThanOrEqual(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageBytes!);
  });

  it("fit a start message with a fully escaped script and maximal args", () => {
    const roster = Array.from({ length: 10_000 }, (_, k) => ({ id: `agent-${k}`.padEnd(64, "x"), allowed: true }));
    const input = { script: escaped.repeat(B.scriptBytes), argsText: JSON.stringify("\"".repeat(B.argsBytes - 2)), maxAgents: 1000, maxItems: 4096, stepTimeoutMs: 5000, capMessages: { maxAgents: "m".repeat(300), maxItems: "m".repeat(300) }, roster };
    const start = JSON.stringify({ op: "start", input });
    expect(start.length).toBeLessThanOrEqual(ORCHESTRATION_IPC_TO_CHILD_CAPS.maxMessageChars);
    expect(orchestrationPageLines(0, start).length).toBeLessThanOrEqual(ORCHESTRATION_IPC_TO_CHILD_CAPS.maxPages);
  });

  it("let a page line of a fully escaped page fit the line cap", () => {
    const [line] = orchestrationPageLines(Number.MAX_SAFE_INTEGER, escaped.repeat(ORCHESTRATION_IPC_PAGE_CHARS));
    expect(line!.length).toBeLessThanOrEqual(ORCHESTRATION_IPC_MAX_LINE_CHARS);
    const [surrogates] = orchestrationPageLines(0, "\uD800".repeat(ORCHESTRATION_IPC_PAGE_CHARS));
    expect(surrogates!.length).toBeLessThanOrEqual(ORCHESTRATION_IPC_MAX_LINE_CHARS);
  });
});

/** Node's permission flags as the host passes them; no OS launcher wraps this child. */
const PERMISSION_FLAGS = ["--permission", "--disallow-code-generation-from-strings", "--disable-proto=throw", "--experimental-vm-modules", "--frozen-intrinsics", "--jitless", "--max-old-space-size=96"];
const workDirs: string[] = [];
afterAll(() => { for (const dir of workDirs) rmSync(dir, { recursive: true, force: true }); });

interface DrivenChild {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pageLines: string[];
  next(timeoutMs?: number): Promise<Record<string, unknown>>;
  send(message: unknown): void;
  writeLine(line: string): void;
  exit(timeoutMs?: number): Promise<number | null>;
}

function driveChild(flags: readonly string[] = PERMISSION_FLAGS): DrivenChild {
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-orchestration-ipc-test-"));
  workDirs.push(cwd);
  const child = spawn(process.execPath, [...flags, "-e", ORCHESTRATION_ENGINE_CHILD_SOURCE], { env: {}, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const reader = createOrchestrationPageReader(ORCHESTRATION_IPC_FROM_CHILD_CAPS);
  const writer = createOrchestrationPageWriter();
  const pageLines: string[] = [];
  const messages: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];
  let buffer = "";
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      pageLines.push(line);
      const result = reader.push(line);
      if (result === undefined) continue;
      const message = result.complete as Record<string, unknown>;
      const take = waiting.shift();
      if (take !== undefined) take(message);
      else messages.push(message);
    }
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    child,
    pageLines,
    next: (timeoutMs = 15_000) => new Promise((resolve, reject) => {
      const queued = messages.shift();
      if (queued !== undefined) return resolve(queued);
      const timer = setTimeout(() => reject(new Error("the child sent no message in time")), timeoutMs);
      waiting.push((message) => { clearTimeout(timer); resolve(message); });
    }),
    send(message) {
      for (const line of writer.lines(JSON.stringify(message))) child.stdin.write(`${line}\n`);
    },
    writeLine(line) {
      child.stdin.write(`${line}\n`);
    },
    exit: (timeoutMs = 15_000) => Promise.race([
      exited,
      new Promise<number | null>((_, reject) => setTimeout(() => { child.kill("SIGKILL"); reject(new Error("the child did not exit in time")); }, timeoutMs))
    ])
  };
}

const startInput = (script: string) => ({
  script,
  argsText: "null",
  maxAgents: 10,
  maxItems: 10,
  stepTimeoutMs: 2000,
  capMessages: { maxAgents: "maxAgents cap", maxItems: "maxItems cap" },
  roster: [{ id: "researcher", allowed: true }]
});

async function listen(server: Server, target: number | string): Promise<void> {
  await new Promise<void>((resolve) => server.listen(target as number, ...(typeof target === "number" ? ["127.0.0.1"] : []), () => resolve()));
}

async function readyChild(flags?: readonly string[]): Promise<DrivenChild> {
  const driven = driveChild(flags);
  const ready = await driven.next();
  expect(ready).toMatchObject({ op: "ready", v: ORCHESTRATION_ENGINE_PROTOCOL });
  return driven;
}

async function probedChild(): Promise<DrivenChild> {
  const driven = await readyChild();
  driven.send({ op: "probe", home: homedir(), port: 9 });
  expect(await driven.next()).toMatchObject({ op: "probe" });
  return driven;
}

describe("orchestration child driver framing (unconfined child, spawned here)", () => {
  it("pages a state over 1 MiB (600 log lines of 2 KiB) and the host reader reassembles it", async () => {
    const driven = await probedChild();
    const linesBefore = driven.pageLines.length;
    driven.send({ op: "start", input: startInput("for (let k = 0; k < 600; k += 1) log(String(k).padStart(4, '0') + 'x'.repeat(2044)); return await agent('done?');") });
    const first = await driven.next();
    const state = first.state as { status: string; logs: string[]; requests: { i: number; prompt: string }[] };
    expect(first.op).toBe("state");
    expect(state.status).toBe("running");
    expect(state.logs).toHaveLength(600);
    expect(state.logs.every((line, k) => line.length === 2048 && line.startsWith(String(k).padStart(4, "0")))).toBe(true);
    expect(state.requests).toEqual([{ i: 0, agent: "researcher", prompt: "done?", occ: 0 }]);
    const statePages = driven.pageLines.slice(linesBefore);
    expect(JSON.stringify(first).length).toBeGreaterThan(1024 * 1024);
    expect(statePages.length).toBe(Math.ceil(JSON.stringify(first).length / ORCHESTRATION_IPC_PAGE_CHARS));
    expect(statePages.every((line) => line.length <= ORCHESTRATION_IPC_MAX_LINE_CHARS)).toBe(true);
    driven.send({ op: "deliver", i: 0, outcome: { ok: true, text: "yes" } });
    const done = await driven.next();
    expect(done).toEqual({ op: "state", state: { status: "done", requests: [], logs: [], result: "yes" } });
    driven.send({ op: "stop" });
    expect(await driven.exit()).toBe(0);
  }, 30_000);

  it("hands the host reader the deepest value the realm serializes and a final value of empty arrays at the final-value bound", async () => {
    const deepest = await probedChild();
    deepest.send({ op: "start", input: startInput(
      "const nest = (d) => { let v = 0; for (let k = 0; k < d; k += 1) v = [v]; return v; };" +
      "const fits = (d) => { try { JSON.stringify(nest(d), (key, value) => value); return true; } catch { return false; } };" +
      "let lo = 1, hi = 1 << 16; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits(mid)) lo = mid; else hi = mid - 1; }" +
      "log(String(lo)); return nest(lo - 64);"
    ) });
    const deep = (await deepest.next()).state as { status: string; logs: string[]; result: unknown };
    expect(deep.status).toBe("done");
    const realmDepth = Number(deep.logs[0]);
    expect(realmDepth).toBeGreaterThan(256);
    expect(realmDepth + 2).toBeLessThanOrEqual(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxDepth!);
    let depth = 0;
    for (let value = deep.result; Array.isArray(value); value = value[0] as unknown) depth += 1;
    expect(depth).toBe(realmDepth - 64);
    deepest.child.kill("SIGKILL");
    const empties = Math.floor((ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes - 1) / 3);
    const widest = await probedChild();
    widest.send({ op: "start", input: startInput(`const r = []; for (let k = 0; k < ${empties}; k += 1) r.push([]); return r;`) });
    const wide = (await widest.next()).state as { status: string; result: unknown[] };
    expect(wide.status).toBe("done");
    expect(wide.result).toHaveLength(empties);
    expect(JSON.stringify(wide.result).length).toBe(ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes);
    widest.child.kill("SIGKILL");
  }, 30_000);

  it("takes a start message paged over several host pages", async () => {
    const driven = await probedChild();
    const filler = "a".repeat(ORCHESTRATION_IPC_PAGE_CHARS * 2);
    driven.send({ op: "start", input: startInput(`const pad = ${JSON.stringify(filler)}; return pad.length;`) });
    expect(await driven.next()).toEqual({ op: "state", state: { status: "done", requests: [], logs: [], result: filler.length } });
    driven.child.kill("SIGKILL");
  }, 30_000);

  // Each case would reassemble to a valid probe if the rule it breaks were not enforced, so only that rule can end the child.
  const probeText = '{"op":"probe","home":"/","port":9}';
  const [head, tail] = [probeText.slice(0, 20), probeText.slice(20)];
  const violations: readonly (readonly [string, (driven: DrivenChild) => void])[] = [
    ["a seq gap", (d) => { d.writeLine(page({ seq: 0, last: false, data: head })); d.writeLine(page({ seq: 2, data: tail })); }],
    ["a repeated page", (d) => { d.writeLine(page({ seq: 0, last: false, data: head })); d.writeLine(page({ seq: 0, data: tail })); }],
    ["an interleaved page", (d) => { d.writeLine(page({ id: 0, seq: 0, last: false, data: head })); d.writeLine(page({ id: 1, seq: 1, data: tail })); }],
    ["a page of an unknown message", (d) => { d.writeLine(page({ id: 1, data: probeText })); }],
    ["a page with an unknown field", (d) => { d.writeLine(page({ data: probeText, extra: true })); }],
    ["a line that is not JSON", (d) => { d.writeLine("not json"); }],
    ["a reassembled text that is not JSON", (d) => { d.writeLine(page({ data: probeText.slice(0, -1) })); }],
    ["a reassembled message that is not an object", (d) => { d.writeLine(page({ data: `[${probeText}]` })); }],
    ["a reassembled null", (d) => { d.writeLine(page({ data: "null" })); }],
    ["a page over a page of text", (d) => { d.writeLine(page({ data: probeText.padEnd(ORCHESTRATION_IPC_PAGE_CHARS + 1, " ") })); }],
    ["a message over the page cap", (d) => {
      const pages = ORCHESTRATION_IPC_TO_CHILD_CAPS.maxPages + 1;
      for (let seq = 0; seq < pages; seq += 1) d.writeLine(page({ seq, last: seq === pages - 1, data: seq === 0 ? head : seq === pages - 1 ? tail : " " }));
    }],
    ["a message over the character cap", (d) => {
      const chunk = " ".repeat(ORCHESTRATION_IPC_PAGE_CHARS);
      const pages = Math.ceil(ORCHESTRATION_IPC_TO_CHILD_CAPS.maxMessageChars / ORCHESTRATION_IPC_PAGE_CHARS);
      d.writeLine(page({ seq: 0, last: false, data: head }));
      for (let seq = 1; seq <= pages; seq += 1) d.writeLine(page({ seq, last: false, data: chunk }));
      d.writeLine(page({ seq: pages + 1, data: tail }));
    }],
    ["a line over the line cap", (d) => { d.writeLine(page({ data: probeText }) + " ".repeat(ORCHESTRATION_IPC_MAX_LINE_CHARS)); }],
    ["start before the probe", (d) => { d.send({ op: "start", input: startInput("return 1;") }); }],
    ["a probe with an unknown field", (d) => { d.send({ op: "probe", home: "/", port: 9, extra: 1 }); }],
    ["a probe with a bad port", (d) => { d.send({ op: "probe", home: "/", port: 70_000 }); }]
  ];

  for (const [name, act] of violations) {
    it(`exits with code 3 on ${name}`, async () => {
      const driven = await readyChild();
      act(driven);
      expect(await driven.exit()).toBe(3);
    }, 20_000);
  }

  const input = startInput("return 1;");
  it.each([
    ["an extra field across start pages", { op: "start", input, extra: "x".repeat(ORCHESTRATION_IPC_PAGE_CHARS) }],
    ["a missing script", { op: "start", input: { ...input, script: undefined } }],
    ["an invalid args JSON string", { op: "start", input: { ...input, argsText: "{" } }],
    ["a nonnumeric agent cap", { op: "start", input: { ...input, maxAgents: "10" } }],
    ["an extra cap message field", { op: "start", input: { ...input, capMessages: { ...input.capMessages, extra: "x" } } }],
    ["a nonboolean roster flag", { op: "start", input: { ...input, roster: [{ id: "researcher", allowed: 1 }] } }],
    ["an extra stop field", { op: "stop", extra: true }]
  ])("exits with code 3 on %s after reassembly", async (_name, message) => {
    const driven = await probedChild();
    driven.send(message);
    driven.child.stdin.end();
    expect(await driven.exit()).toBe(3);
  }, 20_000);

  it.each([
    ["an extra field", { i: 0, outcome: { ok: true, text: "yes" }, extra: true }],
    ["a negative index", { i: -1, outcome: { ok: true, text: "yes" } }],
    ["a missing success text", { i: 0, outcome: { ok: true } }],
    ["a mistyped error", { i: 0, outcome: { ok: false, error: 7 } }],
    ["fields from both outcome variants", { i: 0, outcome: { ok: true, text: "yes", error: "no" } }]
  ])("exits with code 3 on deliver with %s", async (_name, message) => {
    const driven = await probedChild();
    driven.send({ op: "start", input: startInput("return await agent('done?');") });
    expect(await driven.next()).toMatchObject({ op: "state", state: { status: "running" } });
    driven.send({ op: "deliver", ...message });
    driven.child.stdin.end();
    expect(await driven.exit()).toBe(3);
  }, 20_000);

  it("exits with code 3 on a page of a finished message and on a second probe", async () => {
    const finished = await probedChild();
    finished.writeLine(page({ id: 0, seq: 0, data: '{"op":"probe","home":"/","port":9}' }));
    expect(await finished.exit()).toBe(3);
    const twice = await probedChild();
    twice.send({ op: "probe", home: "/", port: 9 });
    expect(await twice.exit()).toBe(3);
  }, 30_000);

  it("exits with code 3 when stdin ends inside a message", async () => {
    const driven = await readyChild();
    driven.writeLine(page({ last: false, data: "{" }));
    driven.child.stdin.end();
    expect(await driven.exit()).toBe(3);
  }, 20_000);
});

describe("orchestration child driver probe (unconfined child, spawned here)", () => {
  it("reports connected for a listening TCP port and unix socket, and blocked for home under --permission", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-orchestration-ipc-probe-"));
    workDirs.push(dir);
    const tcp = createServer((socket) => socket.destroy());
    const unix = createServer((socket) => socket.destroy());
    const unixPath = path.join(dir, "probe.sock");
    await listen(tcp, 0);
    await listen(unix, unixPath);
    try {
      const port = (tcp.address() as { port: number }).port;
      const driven = await readyChild();
      driven.send({ op: "probe", home: homedir(), port, unixPath });
      expect(await driven.next()).toEqual({ op: "probe", tcp: "connected", home: "blocked", unix: "connected" });
      driven.child.kill("SIGKILL");
    } finally {
      tcp.close();
      unix.close();
    }
  }, 20_000);

  it("reports blocked for a closed port and a missing socket, and read for a readable home without --permission", async () => {
    const closed = createServer();
    await listen(closed, 0);
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const home = mkdtempSync(path.join(tmpdir(), "omega-orchestration-ipc-home-"));
    workDirs.push(home);
    const driven = await readyChild(PERMISSION_FLAGS.filter((flag) => flag !== "--permission"));
    driven.send({ op: "probe", home, port, unixPath: path.join(home, "missing.sock") });
    expect(await driven.next()).toEqual({ op: "probe", tcp: "blocked", home: "read", unix: "blocked" });
    driven.send({ op: "start", input: startInput("return 2;") });
    expect(await driven.next()).toMatchObject({ op: "state", state: { status: "done", result: 2 } });
    driven.child.kill("SIGKILL");
  }, 20_000);

  it("reports unix as blocked when no socket path is given", async () => {
    const driven = await readyChild();
    driven.send({ op: "probe", home: "/nonexistent-omega-home", port: 9 });
    const probe = await driven.next();
    expect(probe).toMatchObject({ op: "probe", home: "blocked", unix: "blocked" });
    expect(Object.keys(probe).sort()).toEqual(["home", "op", "tcp", "unix"]);
    driven.child.kill("SIGKILL");
  }, 20_000);
});
