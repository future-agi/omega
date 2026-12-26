import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

/**
 * The program at a real terminal, from outside: `omega` alone opens the chat, and a key that is pasted at a question which shows its answer
 * is never written. The bytes that the program sends to its terminal are read, not a picture of them.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../dist/index.js");
const BRIDGE = path.resolve(here, "../scripts/tui-e2e/pty_bridge.py");
const scratch = mkdtempSync(path.join(tmpdir(), "omega-at-a-terminal-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function computer(more: Record<string, string> = {}) {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const work = path.join(home, "shop");
  mkdirSync(work);
  const env = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: home,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    OMEGA_NO_UPDATE_CHECK: "1",
    OLLAMA_HOST: "http://127.0.0.1:9",
    ...more,
  };
  return { work, env };
}

const open: ChildProcessWithoutNullStreams[] = [];
afterEach(() => {
  for (const child of open.splice(0)) child.stdin.end();
});

function start(
  args: readonly string[],
  more: Record<string, string> = {},
  { work, env } = computer(more),
) {
  const child = spawn(
    "python3",
    ["-I", BRIDGE, "100", "40", "--", process.execPath, CLI, ...args],
    { cwd: work, env },
  );
  open.push(child);
  let written = "";
  child.stdout.on("data", (chunk: Buffer) => (written += chunk.toString("utf8")));
  child.stderr.resume();
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let from = 0;
  return {
    written: () => written,
    wait,
    /** What stands there since the last `until`. */
    async until(words: string, timeoutMs = 60_000): Promise<void> {
      const end = Date.now() + timeoutMs;
      while (written.indexOf(words, from) < 0) {
        if (Date.now() > end) throw new Error(`"${words}" did not come:\n${written.slice(from)}`);
        await wait(50);
      }
      from = written.indexOf(words, from) + words.length;
      await wait(400);
    },
    async type(keys: string): Promise<void> {
      child.stdin.write(keys);
      await wait(200);
    },
  };
}

describe("omega at a terminal", () => {
  it("alone it opens the chat, asks about the folder, and then how to connect a model; Esc gives the message box", async () => {
    const chat = start([]);
    await chat.until("shop");
    await chat.until("rust");
    await chat.wait(1_500);
    await chat.type("\r");
    await chat.until("Connect a model");
    expect(chat.written()).not.toContain("how do you want to start");
    expect(chat.written()).not.toContain("two steps");
    await chat.wait(1_000);
    await chat.type("\u001b");
    await chat.until("/login");
  }, 120_000);

  it("prints what it always printed in a pipe and in CI", () => {
    for (const more of [{}, { CI: "true" }]) {
      const { work, env } = computer(more);
      const piped = spawnSync(process.execPath, [CLI], { cwd: work, env, encoding: "utf8" });
      expect([piped.status, piped.stderr]).toEqual([0, ""]);
      expect(piped.stdout).toContain("Get chatting in two steps:");
    }
    const { work, env } = computer();
    const wrong = spawnSync(process.execPath, [CLI, "chatt"], { cwd: work, env, encoding: "utf8" });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("Unknown command: chatt. Did you mean omega chat?");
  }, 60_000);
});

describe("omega setup at a terminal", () => {
  it("begins with the newest model that the key's own list has, and says nothing of files", async () => {
    const server = createServer((_request, response) => {
      const data = ["gpt-4o", "gpt-6.3-astra", "whisper-1"].map((id) => ({ id, object: "model" }));
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const setup = start(["setup"], { OPENAI_BASE_URL: address });
      await setup.until("Connect a model");
      await setup.type("\u001b[B");
      await setup.type("\r");
      await setup.until("Paste your API key");
      await setup.type(["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-"));
      await setup.type("\r");
      await setup.until("Ready. Model: gpt-6.3-astra");
      expect(setup.written()).not.toMatch(/connect\.json|0600|Configure which/u);

      const named = start(["setup", "openai"], { OPENAI_BASE_URL: address });
      await named.until("Paste your openai API key");
      await named.type(["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-"));
      await named.type("\r");
      await named.until("Ready. Model: gpt-6.3-astra");

      const own = computer({ OPENAI_BASE_URL: address });
      const login = start(["login", "openai"], {}, own);
      await login.until("Paste your openai API key");
      await login.type(["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-"));
      await login.type("\r");
      await login.until("Stored openai API key");
      await login.until("omega doctor --online"); // the end of what it says
      // It is no choice of the person: a later default of Omega can take its place.
      const saved = readFileSync(path.join(own.env.HOME, ".omega", "config.json"), "utf8");
      expect(JSON.parse(saved)).toMatchObject({ backend: "openai" });
      expect(saved).not.toContain("astra");
      const chat = start([], {}, own);
      await chat.until("rust");
      await chat.wait(1_500);
      await chat.type("\r");
      await chat.until("GPT 6.3 Astra");
    } finally {
      await new Promise((done) => server.close(done));
    }
  }, 120_000);

  it("the model that is picked for a service of one's own is the one of every next chat, also when another was picked before", async () => {
    const server = createServer((_request, response) => {
      const others = Array.from({ length: 9 }, (_, at) => `house-${at}`);
      const data = ["gpt-4o", "gpt-6.3-astra", "qwen3", ...others].map((id) => ({ id }));
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const own = computer();
      const address = `127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      for (const model of ["qwen3", "gpt-6.3-astra"]) {
        const setup = start(["setup"], {}, own);
        await setup.until("Another service with its own address");
        for (const keys of ["\u001b[B", "\u001b[B", "\r"]) await setup.type(keys);
        await setup.until("The address of the service");
        await setup.type(address);
        await setup.type("\r");
        await setup.until("The key for");
        await setup.type("made-up");
        await setup.type("\r");
        await setup.until("Which model of");
        await setup.type(model);
        await setup.type("\r");
        await setup.until(`Ready. Model: ${model}`);
        const file = path.join(own.env.HOME, ".omega", "config.json");
        expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ model });
        const elsewhere = path.join(own.env.HOME, "elsewhere");
        mkdirSync(elsewhere, { recursive: true });
        const chat = start([], {}, { work: elsewhere, env: own.env });
        if (model === "qwen3") {
          await chat.until("rust"); // the folder is asked about once
          await chat.wait(1_500);
          await chat.type("\r");
        }
        await chat.until(model === "qwen3" ? model : "GPT 6.3 Astra");
        await chat.type("\u0003");
        await chat.type("\u0003");
      }
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }, 180_000);
});

describe("a key that is pasted at a question which shows its answer", () => {
  // Put together here, so that no file holds a text that looks like a key.
  const known = ["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-");
  const unknown = "9f8e7d6c5b4a3928".repeat(2);
  /** No piece of it that is long enough to help anybody. */
  const expectUnseen = (written: string, key: string): void => {
    for (let at = 0; at + 8 <= key.length; at += 4)
      expect(written).not.toContain(key.slice(at, at + 8));
  };

  it("Enter came a moment before the paste: the key is not shown, and the hidden field comes back", async () => {
    // Without the list, as in a terminal that cannot move its cursor, `openai` offers its sign-in behind the key.
    const setup = start(["setup"], { TERM: "dumb" });
    await setup.until("Configure which?");
    await setup.type("openai\r");
    await setup.until("or press Enter for OAuth sign-in");
    await setup.type("\r");
    await setup.until("Type 'yes' to acknowledge");
    await setup.type(known);
    await setup.until("That looked like a key. Paste it here, it stays hidden.");
    await setup.until("or press Enter for OAuth sign-in");
    await setup.type(known.slice(0, 20));
    await setup.type(known.slice(20));
    expectUnseen(setup.written(), known);
  }, 120_000);

  it("a key in two pieces that begins like no other is not shown either, and the question stands there again", async () => {
    const login = start(["login", "openai", "--oauth"]);
    await login.until("Type 'yes' to acknowledge");
    await login.type(unknown.slice(0, 9));
    await login.type(`${unknown.slice(9)}\r`);
    await login.until("That looked like a key, so it was not shown and not used.");
    await login.until("Type 'yes' to acknowledge");
    expectUnseen(login.written(), unknown);
    await login.type("no\r");
    await login.until("Not acknowledged; nothing changed.");
  }, 120_000);

  it("it does not come back with Up or Ctrl+Y, and none of it shows when it was copied with a line break inside", async () => {
    const login = start(["login", "openai", "--oauth"]);
    await login.until("Type 'yes' to acknowledge");
    await login.type(`${known}\r`);
    await login.until("That looked like a key, so it was not shown and not used.");
    await login.until("Type 'yes' to acknowledge");
    for (const keys of ["\u001b[A", "\u0019", "\u001b[A\u001b[A", "\u001f"]) await login.type(keys);
    await login.type(known); // without Enter: it is wiped
    await login.until("Type 'yes' to acknowledge");
    await login.type("\u0019");
    await login.type(`${known.slice(0, 22)}\r${known.slice(22)}`);
    await login.until("Type 'yes' to acknowledge");
    await login.type(`${unknown.slice(0, 15)}\r${unknown.slice(15)}\r`);
    await login.until("Type 'yes' to acknowledge");
    expectUnseen(login.written(), known);
    expectUnseen(login.written(), unknown);
    await login.type("no\r");
    await login.until("Not acknowledged; nothing changed.");
  }, 120_000);

  it("Enter alone at the key of a named company asks once more, so that the paste does not land in the shell", async () => {
    const login = start(["login", "groq"]);
    await login.until("Paste your groq API key (input hidden)");
    await login.type("\r");
    await login.until("There is no key yet. Paste it here, it stays hidden. Enter alone stops.");
    await login.type(known);
    expectUnseen(login.written(), known);
  }, 60_000);

  it("the address of a service hides it at once", async () => {
    const setup = start(["setup"]);
    await setup.until("Another service with its own address");
    await setup.type("\u001b[B");
    await setup.type("\u001b[B");
    await setup.type("\r");
    await setup.until("The address of the service");
    await setup.type(unknown.slice(0, 9));
    await setup.type(unknown.slice(9));
    await setup.type("\r");
    await setup.until("That looks like a key.");
    expectUnseen(setup.written(), unknown);
  }, 60_000);
});
