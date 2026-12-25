import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const GOOD = '{"count":7}';
const WRONG = '{"count":"seven"}';
const WORSE = '{"other":1}';
/** `cut`: the reply ends at the output limit. `drops`: the connection drops after this part of the reply. */
type Part = { readonly text: string; readonly end: "cut" | "drops" };
type Reply = string | "fails" | "busy" | "hangs" | Part;
const cut = (text: string): Part => ({ text, end: "cut" });
const drops = (text: string): Part => ({ text, end: "drops" });

async function ask(
  replies: readonly Reply[],
  options: { flags?: readonly string[]; typed?: boolean; schema?: boolean } = {},
) {
  const workspace = mkdtempSync(path.join(tmpdir(), "held-answer-"));
  folders.push(workspace);
  const schema = path.join(workspace, "schema.json");
  writeFileSync(
    schema,
    JSON.stringify({
      type: "object",
      required: ["count"],
      properties: { count: { type: "integer" } },
    }),
  );
  let calls = 0;
  const provider = {
    id: "fixture",
    supports: ["text"],
    async generate() {
      throw new Error("not used");
    },
    async *stream(request: { signal?: AbortSignal }): AsyncIterable<ModelStreamEvent> {
      const reply = replies[calls++] ?? "fails";
      if (reply === "busy") throw Object.assign(new Error("HTTP 503 busy"), { status: 503 });
      if (reply === "fails") throw new Error("the provider said no");
      if (reply === "hangs") {
        await new Promise((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      const { text, end } = typeof reply === "string" ? { text: reply, end: "stop" } : reply;
      for (const part of [text.slice(0, 5), text.slice(5)]) {
        yield { kind: "model.stream.delta", content: part } as ModelStreamEvent;
      }
      if (end === "drops") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      const raw = { finish_reason: end === "cut" ? "length" : "stop" };
      yield {
        kind: "model.stream.completed",
        response: { content: text, raw },
      } as ModelStreamEvent;
    },
  } as unknown as ModelProvider;
  let stdout = "";
  let stderr = "";
  const code = await chatCommand(
    [
      "--model",
      "fixture",
      "--session",
      "held",
      "--lean",
      "--no-learning",
      ...(options.schema === false ? [] : ["--output-schema", schema]),
      ...(options.flags ?? []),
      "-p",
      "count it",
    ],
    {
      stdout: { isTTY: false, write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
      ...(options.typed === true ? { stdinIsTty: true } : {}),
      isTty: false,
      sleep: async () => undefined,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: { ...process.env, OMEGA_HOME: workspace },
    } as never,
  );
  return { code, stdout, stderr, calls };
}

/** The schema and a second request cost tokens, and each run has its own folder: the status line names both. */
const withoutTokens = (text: string): string =>
  text.replace(/tok=\d+/gu, "tok=N").replace(/project=held-answer-\S+/gu, "project=P");
const times = (text: string, part: string): number => text.split(part).length - 1;

describe("omega chat --output-schema prints one answer", () => {
  for (const typed of [false, true]) {
    const where = typed ? "stdin at a terminal" : "piped";
    it(`${where}: a first answer that fits is printed as without the flag`, async () => {
      const plain = await ask([GOOD], { typed, schema: false });
      const checked = await ask([GOOD], { typed });
      expect(checked).toMatchObject({ code: 0, calls: 1 });
      expect(withoutTokens(checked.stdout)).toBe(withoutTokens(plain.stdout));
    });

    it(`${where}: only the second answer when the first does not fit`, async () => {
      const plain = await ask([GOOD], { typed });
      const repaired = await ask([WRONG, GOOD], { typed });
      expect(repaired).toMatchObject({ code: 0, calls: 2 });
      expect(withoutTokens(repaired.stdout)).toBe(withoutTokens(plain.stdout));
    });

    it(`${where}: the first answer, exit 2 and the reason when neither fits`, async () => {
      const { code, stdout, stderr } = await ask([WRONG, WORSE], { typed });
      expect(code).toBe(2);
      expect(times(stdout, WRONG)).toBe(1);
      expect(stdout).not.toContain(WORSE);
      expect(stderr).toContain("Output failed --output-schema validation");
    });

    it(`${where}: the first answer when the second request fails`, async () => {
      const { code, stdout } = await ask([WRONG, "fails"], { typed });
      expect(code).toBe(2);
      expect(times(stdout, WRONG)).toBe(1);
    });

    it(`${where}: the first answer when the second request is stopped`, async () => {
      const { stdout, calls } = await ask([WRONG, "hangs"], { typed, flags: ["--timeout", "3s"] });
      expect(calls).toBe(2);
      expect(times(stdout, WRONG)).toBe(1);
    }, 20_000);
  }

  const START = '{"count":7,"note":"the first half, ';
  const REST = 'and the second"}';
  it.each([
    ["the part that goes on breaks off", [cut(START), drops("and the s"), REST], START + REST],
    [
      "that part breaks off twice",
      [cut(START), drops("and"), drops("and the s"), REST],
      START + REST,
    ],
    ["the request for that part is refused first", [cut(START), "busy", REST], START + REST],
    ["the first part breaks off too", [drops(START), cut(START), drops("and"), REST], START + REST],
    ["it is the second answer", [WRONG, cut(START), drops("and the s"), REST], START + REST],
    ["the whole value is written again", [cut('{"count":7,"no'), GOOD], GOOD],
    ["that value breaks off first", [cut('{"count":7,"no'), drops(GOOD.slice(0, 6)), GOOD], GOOD],
  ] as [string, Reply[], string][])(
    "prints a whole answer after a reply cut at the output limit when %s",
    async (_how, replies, answer) => {
      const { code, stdout, calls } = await ask(replies);
      expect({ code, calls }).toEqual({ code: 0, calls: replies.length });
      expect(times(stdout, answer)).toBe(1);
      expect(times(stdout, '{"count"')).toBe(1);
      expect(stdout).not.toContain(WRONG);
    },
  );

  it("prints the longest text once when every try of the part that goes on breaks off", async () => {
    const replies = [cut(START), drops("and the s"), drops("and"), drops("and the")];
    const { code, stdout } = await ask(replies, { flags: ["--max-retries", "2"] });
    expect(code).not.toBe(0);
    expect(times(stdout, START)).toBe(1);
    expect(stdout).toContain(`${START}and the s`);
  });

  it("prints a whole answer, not the longer part that broke off before it", async () => {
    const long = drops(`{"other":"${"long ".repeat(9)}`);
    expect((await ask([long, WRONG, "fails"])).stdout).toContain(WRONG);
    const { code, stdout } = await ask([long, WRONG, WORSE]);
    expect(code).toBe(2);
    expect(times(stdout, WRONG)).toBe(1);
    expect(stdout).not.toContain("long long");
  });

  it("--json --events: a whole second answer is not marked as cut when the first one was", async () => {
    const replies = [cut(START), cut("and "), cut("more "), GOOD];
    const { code, stdout } = await ask(replies, { flags: ["--json", "--events"] });
    expect(code).toBe(0);
    const end = JSON.parse(stdout.trim().split("\n").at(-1)!) as object;
    expect(end).toMatchObject({ type: "run.finished", output: GOOD });
    expect(end).not.toHaveProperty("outputTruncation");
  });

  it("a --max-retries the person gives counts the second try", async () => {
    const none = await ask([WRONG, GOOD], { flags: ["--max-retries", "0"] });
    expect(none).toMatchObject({ code: 2, calls: 1 });
    expect(times(none.stdout, WRONG)).toBe(1);
    // One try is left for the second request, and none to send that one again.
    const one = await ask([WRONG, "busy", GOOD], { flags: ["--max-retries", "1"] });
    expect(one).toMatchObject({ code: 2, calls: 2 });
    const two = await ask([WRONG, "busy", GOOD], { flags: ["--max-retries", "2"] });
    expect(two).toMatchObject({ code: 0, calls: 3 });
    const spent = await ask(["busy", WRONG, GOOD], { flags: ["--max-retries", "1"] });
    expect(spent).toMatchObject({ code: 2, calls: 2 });
  });

  it("--json: one record, with the good answer or with the first one", async () => {
    const good = await ask([WRONG, GOOD], { flags: ["--json"] });
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout).content).toBe(GOOD);
    const bad = await ask([WRONG, WORSE], { flags: ["--json"] });
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      code: "OMEGA_OUTPUT_SCHEMA_MISMATCH",
      output: WRONG,
    });
  });

  for (const [name, replies, last] of [
    ["the second answer", [WRONG, GOOD], GOOD],
    ["the first answer when neither fits", [WRONG, WORSE], WRONG],
    ["the first answer when the second request fails", [WRONG, "fails"], WRONG],
  ] as const) {
    it(`--json --events: the lines after the last retraction are ${name}`, async () => {
      const { stdout } = await ask(replies, { flags: ["--json", "--events"] });
      const lines = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; text?: string; output?: string });
      const from = lines.map((line) => line.type).lastIndexOf("model.retracted");
      expect(from).toBeGreaterThan(0);
      const text = lines
        .slice(from)
        .filter((line) => line.type === "model.delta")
        .map((line) => line.text)
        .join("");
      expect(text).toBe(last);
      const end = lines.at(-1);
      expect(end?.type).toBe("run.finished");
      if (last === GOOD) expect(end?.output).toBe(text);
    });
  }
});

describe("the lines about requests that are sent again, while an answer is held", () => {
  const start = '{"count":';
  it.each<[string, readonly Reply[]]>([
    ["behind an answer that was cut", [cut(start), "busy", "busy", "busy", "7}"]],
    ["behind an answer that does not fit", [WRONG, "busy", "busy", GOOD]],
    ["before any answer", ["busy", "busy", "busy", GOOD]],
  ])("stand in their order and in front of the answer: %s", async (_, replies) => {
    const { code, stdout, calls } = await ask(replies, { flags: ["--max-retries", "3"] });
    expect({ code, calls }).toEqual({ code: 0, calls: replies.length });
    const refused = replies.filter((reply) => reply === "busy");
    const order = [...refused.map((_, index) => `retrying ${index + 1}/3`), GOOD];
    expect(order.map((part) => times(stdout, part))).toEqual(order.map(() => 1));
    const places = order.map((part) => stdout.indexOf(part));
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });
});
