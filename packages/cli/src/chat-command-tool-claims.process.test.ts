/** The built program is killed while a command of its runs. The next one says so, and the command does not run twice. */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../bin/omega.mjs");

let root: string;
let model: Server;
/** The command the model asks for, once in each run of the program; and what it was sent. */
let command: string;
let hasAsked: boolean;
let requests: string[];
const running: ChildProcess[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-tool-claims-"));
  requests = [];
  const event = (delta: object, finish: string | null = null): string =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  model = createServer((request, response) => {
    let body = "";
    request.on("data", (piece: Buffer) => (body += piece.toString()));
    request.on("end", () => {
      requests.push(body);
      const asks = !hasAsked;
      hasAsked = true;
      const call = {
        index: 0,
        id: "call_0",
        type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command }) },
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `${asks ? event({ tool_calls: [call] }) + event({}, "tool_calls") : event({ content: "All looked at." }) + event({}, "stop")}data: [DONE]\n\n`,
      );
    });
  });
  await once(model.listen(0, "127.0.0.1"), "listening");
});
afterEach(() => {
  for (const { pid } of running.splice(0))
    try {
      process.kill(-pid!, "SIGKILL");
    } catch {
      /* it has ended */
    }
  model.closeAllConnections();
  model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function start(message: string) {
  hasAsked = false;
  const chat = spawn(
    process.execPath,
    [
      cli,
      "chat",
      "--backend",
      "gateway",
      "--full-access",
      "--trust-directory",
      "trusted",
      "--session",
      "nightly",
      "-p",
      message,
    ],
    {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: root,
        OMEGA_HOME: join(root, ".omega-home"),
        OMEGA_TELEMETRY: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        OMEGA_MODEL: "made-up",
        OMEGA_MODEL_API_KEY: "made-up",
      },
    },
  );
  running.push(chat);
  const said = { text: "" };
  for (const stream of [chat.stdout, chat.stderr])
    stream.setEncoding("utf8").on("data", (text: string) => (said.text += text));
  return { chat, said, closed: once(chat, "close") };
}
const effects = (): string[] =>
  existsSync(join(root, "effects.txt"))
    ? readFileSync(join(root, "effects.txt"), "utf8").trim().split("\n")
    : [];
const claimFiles = (): string[] =>
  (readdirSync(root, { recursive: true }) as string[]).filter((name) =>
    /claims-[0-9a-f-]+\.jsonl$/u.test(name),
  );

/** Kills the program with everything it started as soon as the command has begun. */
async function killedInTheMiddle(): Promise<void> {
  const { chat, said } = start("publish it");
  for (let tries = 0; tries < 600 && effects().length === 0; tries += 1)
    await new Promise((wait) => setTimeout(wait, 50));
  expect(effects(), said.text).toEqual(["begin"]);
  expect(claimFiles()).toHaveLength(1); // it stood on the disk before the command began
  const table = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/u).map(Number));
  const family = [chat.pid!];
  for (const pid of family)
    family.push(...table.filter(([, parent]) => parent === pid).map(([child]) => child!));
  for (const pid of family)
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* it has ended */
    }
}

describe.skipIf(process.platform === "win32")("a chat that was killed while a command ran", () => {
  it("does not run the same command again, and says to the person and to the model that nobody knows its outcome", async () => {
    command = "echo begin >> effects.txt; sleep 60; echo end >> effects.txt";
    await killedInTheMiddle();
    const before = requests.length;
    const { said, closed } = start("go on");
    await closed;
    expect(effects()).toEqual(["begin"]);
    expect(said.text).toMatch(
      /Outcome unknown, not run again: shell \(echo begin >> effects\.txt;.*was running when Omega ended/u,
    );
    const [first, second] = requests.slice(before);
    expect(first).toContain("The outcome is unknown");
    expect(second).toContain("has not said to run it a second time");
  }, 90_000);

  it("runs another command as ever", async () => {
    command = "echo begin >> effects.txt; sleep 60; echo end >> effects.txt";
    await killedInTheMiddle();
    command = "echo looked >> effects.txt";
    await start("look whether it was published").closed;
    expect(effects()).toEqual(["begin", "looked"]);
  }, 90_000);

  it("has nothing to say after a turn that ended well, and the same command runs in the next one", async () => {
    command = "echo begin >> effects.txt";
    await start("once").closed;
    expect(claimFiles()).toEqual([]);
    const { said, closed } = start("and once more");
    await closed;
    expect(effects()).toEqual(["begin", "begin"]);
    expect(said.text).not.toContain("Outcome unknown");
  }, 90_000);
});
