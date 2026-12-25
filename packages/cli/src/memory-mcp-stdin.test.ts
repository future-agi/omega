import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryMcpCommand } from "./memory-living-command.js";

/** Characters of one, two, three and four bytes. */
const TEXT = "The Zürich office closes at 18:00 (咖啡 न 🏢)";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-stdin-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What the server writes when stdin brings `reads`, and its exit code. */
async function serve(reads: Iterable<Buffer | string>): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await memoryMcpCommand(
    ["--store", path.join(dir, "memory.json"), "--workspace", "w"],
    {
      stdin: (async function* () {
        yield* reads;
      })(),
      stdout: { write: (text: string) => (out += text) },
    },
  );
  return { code, out };
}

const call = (id: number, name: string, args: object): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const remember = call(1, "omega_remember", { content: TEXT });
const recall = call(2, "omega_recall", { query: "office closes" });
const headed = (message: string): string =>
  `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`;
const oneByOne = (text: string): Buffer[] => [...Buffer.from(text)].map((byte) => Buffer.of(byte));

/** The messages of an output in which each has a Content-Length header, by the length the header gives. */
function framed(out: string): string[] {
  const messages: string[] = [];
  for (let rest = Buffer.from(out); rest.length > 0; ) {
    const header = /^Content-Length: (\d+)\r\n\r\n/u.exec(rest.toString("latin1"));
    expect(header, rest.toString("utf8", 0, 60)).not.toBeNull();
    const end = header![0].length + Number(header![1]);
    messages.push(rest.toString("utf8", header![0].length, end));
    rest = rest.subarray(end);
  }
  return messages;
}

const idsOf = (messages: readonly string[]): unknown[] =>
  messages.map((message) => (JSON.parse(message) as { id: unknown }).id);

describe("omega memory mcp: messages that arrive in parts", () => {
  it("stores every character of a memory that arrives one byte at a time", async () => {
    const { code, out } = await serve(oneByOne(`${remember}\n${recall}\n`));
    const answers = out.trimEnd().split("\n");
    expect(idsOf(answers)).toEqual([1, 2]);
    expect(answers[1]).toContain(TEXT);
    expect(code).toBe(0);
  });

  it("does so with Content-Length headers, and answers each message with one", async () => {
    const { out } = await serve(oneByOne(headed(remember) + headed(recall)));
    const answers = framed(out);
    expect(idsOf(answers)).toEqual([1, 2]);
    expect(answers[1]).toContain(TEXT);
  });

  it("writes U+2028 and U+2029 as escapes, on a line and behind a header", async () => {
    const id = "a\u2028b\u2029c";
    const ping = JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });
    for (const [message, messages] of [
      [`${ping}\n`, (out: string) => out.trimEnd().split("\n")],
      [ping, (out: string) => out.trimEnd().split("\n")],
      [headed(ping), framed],
    ] as const) {
      const { out } = await serve(oneByOne(message));
      expect(out).not.toMatch(/[\u2028\u2029]/u);
      expect(idsOf(messages(out))).toEqual([id]);
    }
  });

  it("reads two messages wherever the bytes are cut in two", async () => {
    const list = JSON.stringify({ jsonrpc: "2.0", id: "é你🏢", method: "ping" });
    const other = JSON.stringify({ jsonrpc: "2.0", id: "🏢你é", method: "ping" });
    for (const [sent, read] of [
      [`${list}\n${other}\n`, (out: string) => out.trimEnd().split("\n")],
      [headed(list) + headed(other), framed],
    ] as const) {
      const bytes = Buffer.from(sent);
      for (let cut = 1; cut < bytes.length; cut += 1) {
        const { out } = await serve([bytes.subarray(0, cut), bytes.subarray(cut)]);
        expect(idsOf(read(out)), `cut after ${cut} bytes`).toEqual(["é你🏢", "🏢你é"]);
      }
    }
  });

  it("answers a last message that has no line end", async () => {
    await serve([`${remember}\n`]);
    const { code, out } = await serve(oneByOne(recall));
    expect(idsOf(out.trimEnd().split("\n"))).toEqual([2]);
    expect(out).toContain(TEXT);
    expect(code).toBe(0);
  });

  it("goes on after bytes that are not text, and after a header without a length", async () => {
    const bad = Buffer.concat([Buffer.from('{"id":"'), Buffer.of(0xff, 0xfe), Buffer.from('"')]);
    const { out } = await serve([
      Buffer.concat([
        Buffer.from(`Content-Length: ${bad.length}\r\n\r\n`),
        bad,
        Buffer.from(`Content-Length: none\r\n\r\n\r\n${headed(recall)}`),
      ]),
    ]);
    expect(idsOf(framed(out))).toEqual([null, 2]);
  });
});
