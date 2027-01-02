import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

/**
 * A chat that every process continues anew. The vendor reuses its cache of a request only up to the first byte that
 * differs, so what one process sent in front of its new message must stand unchanged in the request of the next one.
 */
type Block = Readonly<Record<string, unknown>>;
interface Body {
  readonly system: readonly Block[];
  readonly tools: readonly Block[];
  readonly messages: readonly { readonly role: string; readonly content: readonly Block[] }[];
}

const bodies: { readonly turn: number; readonly body: Body }[] = [];
const homes: string[] = [];
let server: Server;
let baseUrl = "";
let turn = 0;
let toolTurn = -1;

beforeAll(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    request.on("end", () => {
      const isFirst = !bodies.some((sent) => sent.turn === turn);
      bodies.push({ turn, body: JSON.parse(raw) as Body });
      const callsTool = isFirst && turn === toolTurn;
      const event = (type: string, data: Block): void => {
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      event("message_start", {
        message: { id: `msg_${bodies.length}`, role: "assistant", content: [], usage: {} },
      });
      event("content_block_start", {
        index: 0,
        content_block: callsTool
          ? { type: "tool_use", id: `toolu_${turn}`, name: "file_read", input: {} }
          : { type: "text", text: "" },
      });
      event("content_block_delta", {
        index: 0,
        delta: callsTool
          ? { type: "input_json_delta", partial_json: '{"path":"notes.txt"}' }
          : { type: "text_delta", text: `Answer ${turn}: three lines.` },
      });
      event("content_block_stop", { index: 0 });
      event("message_delta", {
        delta: { stop_reason: callsTool ? "tool_use" : "end_turn" },
        usage: { output_tokens: 9 },
      });
      event("message_stop", {});
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

const question = (at: number): string => `Question number ${at}: what does notes.txt say?`;

/** The serialized blocks of a request in the order the vendor reads them. The cache marker is no part of the text. */
function blocksOf({ tools, system, messages }: Body): string[] {
  const text = (value: unknown): string =>
    JSON.stringify(value, (key, inner: unknown) => (key === "cache_control" ? undefined : inner));
  return [
    `tools ${text(tools)}`,
    ...system.map((block) => `system ${text(block)}`),
    ...messages.flatMap(({ role, content }) => content.map((block) => `${role} ${text(block)}`)),
  ];
}

/** How many blocks go up to and including the last one the request marks for the cache. */
function cachedBlocks({ tools, system, messages }: Body): number {
  const all = [{ cache_control: undefined }, ...system, ...messages.flatMap((m) => m.content)];
  expect(tools.length).toBeGreaterThan(0);
  return all.map((block) => (block as Block).cache_control !== undefined).lastIndexOf(true) + 1;
}

async function resumeSession(turns: number, flags: readonly string[]): Promise<Body[]> {
  bodies.length = 0;
  const home = mkdtempSync(path.join(tmpdir(), "omega-resume-prefix-"));
  homes.push(home);
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace);
  writeFileSync(path.join(workspace, "notes.txt"), "alpha\nbeta\ngamma\n");
  for (turn = 0; turn < turns; turn += 1) {
    const code = await chatCommand(
      [
        ...["--backend", "anthropic", "--model", "claude-opus-5-6"],
        ...["--session", "s1", "--session-store", path.join(home, "sessions.json")],
        ...["--memory-store", path.join(home, "memory.json")],
        ...["--json", "--events", "--dangerously-allow-all-tools", ...flags],
        question(turn),
      ],
      {
        workspace,
        isTty: false,
        stdout: { write: () => true },
        env: {
          PATH: process.env.PATH,
          HOME: home,
          OMEGA_HOME: path.join(home, ".omega"),
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: "test-key",
        },
      },
    );
    expect(code).toBe(0);
  }
  return Array.from({ length: turns }, (_, at) => bodies.find((sent) => sent.turn === at)!.body);
}

describe("a session resumed by one process after another", () => {
  it.each([
    ["with its defaults, a tool turn first", [], 0],
    ["--lean without learning, a tool turn in the middle", ["--lean", "--no-learning"], 1],
  ])(
    "%s: no byte in front of a new message changes",
    async (_name, flags, withTool) => {
      toolTurn = withTool;
      const requests = await resumeSession(4, flags);
      expect(bodies.filter((sent) => sent.turn === toolTurn)).toHaveLength(2);

      for (const [at, request] of requests.entries()) {
        const next = requests[at + 1];
        if (next === undefined) continue;
        const [before, after] = [blocksOf(request), blocksOf(next)];
        // The vendor sees the message as the person wrote it: nothing of this turn stands in front of it in its own block.
        const asked = before.indexOf(
          `user ${JSON.stringify({ type: "text", text: question(at) })}`,
        );
        expect(asked, "the new message, unchanged").toBeGreaterThan(0);
        // All in front of the new message, and that message itself, open the next request byte for byte.
        expect(after.slice(0, asked + 1).join("\n"), `resume ${at + 1}`).toBe(
          before.slice(0, asked + 1).join("\n"),
        );
        // So does everything the request marked for the cache.
        expect(cachedBlocks(request), "blocks in the cache").toBe(asked + 1);
      }
    },
    300_000,
  );
});
