/** A full screen that opens a chat whose last window was killed while a command ran. */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

let home: string;
let server: Server;
let sent: string[];
let script: ((response: ServerResponse) => void)[];
const COMMAND = "echo published >> effects.txt";

const piece = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const answers =
  (...pieces: readonly string[]) =>
  (response: ServerResponse): void => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`${pieces.join("")}data: [DONE]\n\n`);
  };
const says = (text: string) => answers(piece({ content: text }), piece({}, "stop"));
const runs = (command: string) =>
  answers(
    piece({
      tool_calls: [
        {
          index: 0,
          id: "call_0",
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command }) },
        },
      ],
    }),
    piece({}, "tool_calls"),
  );

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-claims-tui-"));
  [sent, script] = [[], []];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      if (request.method !== "POST") return response.end("{}");
      sent.push(body);
      (script.length > 1 ? script.shift()! : script[0]!)(response);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

async function open(answer: "once" | "deny" = "deny") {
  const messages: TuiMessage[] = [],
    asked: string[] = [];
  let statuses: Partial<TuiStatus>[] = [];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    OMEGA_MODEL: "made-up",
    OMEGA_MODEL_API_KEY: "made-up",
  };
  const controller = createLiveTuiController({
    args: [
      "--backend",
      "gateway",
      "--no-society-auto",
      "--trust-directory",
      "trusted",
      "--full-access",
      "--session",
      "nightly",
    ],
    workspaceRoot: home,
    io: { memory: new InMemoryMemoryStore(), env },
  });
  await controller.start({
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status),
    onModelOptions: () => {},
    onExit: () => {},
    onApproval: (request) => {
      asked.push(JSON.stringify(request));
      setTimeout(() => controller.resolveApproval(request.id, answer), 5);
    },
  });
  await vi.waitFor(
    () => expect(statuses.some(({ sessionReady }) => sessionReady === true)).toBe(true),
    20_000,
  );
  const ask = async (text: string): Promise<void> => {
    statuses = [];
    controller.submit(text);
    await vi.waitFor(
      () => expect(statuses.some(({ settledTurn }) => settledTurn === true)).toBe(true),
      30_000,
    );
  };
  return {
    controller,
    messages,
    asked,
    ask,
    said: () => messages.map(({ text }) => text).join("\n"),
  };
}
const effects = (): string[] =>
  existsSync(path.join(home, "effects.txt"))
    ? readFileSync(path.join(home, "effects.txt"), "utf8").trim().split("\n")
    : [];
const claims = (): string[] =>
  (readdirSync(home, { recursive: true }) as string[])
    .filter((name) => /claims-[0-9a-f-]+\.jsonl$/u.test(name))
    .map((name) => path.join(home, name));

/** What a window leaves that is killed while `COMMAND` runs: its own row, of a process that is gone. */
async function leftByAKilledWindow(): Promise<void> {
  script = [runs(`${COMMAND}; cp "$(find . -name 'claims-*.jsonl')" claims.copy`), says("Done.")];
  const { controller, ask } = await open();
  await ask("publish it");
  await controller.shutdown?.();
  const [begin] = readFileSync(path.join(home, "claims.copy"), "utf8")
    .trim()
    .split("\n")
    .map(
      (line) => JSON.parse(line) as { begin: Record<string, unknown>; by: Record<string, unknown> },
    );
  // The folder of the chat is the one beside its saved outputs; a second run of the same command finds it.
  script = [runs(`find . -name 'claims-*.jsonl' > folder.txt; ${COMMAND}`), says("Done.")];
  const again = await open();
  await again.ask("and once more");
  await again.controller.shutdown?.();
  const folder = path.dirname(
    path.join(home, readFileSync(path.join(home, "folder.txt"), "utf8").trim()),
  );
  const { createHash } = await import("node:crypto");
  const { canonicalJson } = await import("../forged-tools.js");
  const digest = createHash("sha256")
    .update(`shell\n${canonicalJson({ command: COMMAND })}`)
    .digest("hex");
  const row = {
    begin: { ...begin!.begin, what: COMMAND, digest },
    by: { pid: 2 ** 22 - 7, startedAt: "2020-01-01T00:00:00.000Z" },
  };
  writeFileSync(
    path.join(folder, "claims-00000000-0000-4000-8000-000000000000.jsonl"),
    `${JSON.stringify(row)}\n`,
  );
  rmSync(path.join(home, "effects.txt"), { force: true });
  sent = [];
}

describe("the full screen of a chat whose last window was killed while a command ran", () => {
  it("says so at the start, asks before the same command even with full access, and does not run it after a no", async () => {
    await leftByAKilledWindow();
    script = [runs(COMMAND), says("I looked, and left it.")];
    const { controller, asked, ask, said } = await open("deny");
    expect(said()).toContain(
      `Outcome unknown, not run again: shell (${COMMAND}) was running when Omega ended.`,
    );
    await ask("go on");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("It may have taken effect already");
    expect(effects()).toEqual([]);
    expect(sent[0]).toContain("The outcome is unknown");
    await controller.shutdown?.();
    // The next window does not say it again, and asks all the same.
    expect(claims()).toHaveLength(1);
    script = [runs(COMMAND), says("I left it once more.")];
    const later = await open("deny");
    expect(later.said()).not.toContain("Outcome unknown");
    await later.ask("go on");
    expect(later.asked).toHaveLength(1);
    expect(effects()).toEqual([]);
    await later.controller.shutdown?.();
  }, 90_000);

  it("runs it once more after a yes", async () => {
    await leftByAKilledWindow();
    script = [runs(COMMAND), says("Published.")];
    const { controller, asked, ask } = await open("once");
    await ask("go on");
    expect(asked).toHaveLength(1);
    expect(effects()).toEqual(["published"]);
    await controller.shutdown?.();
  }, 90_000);
});
