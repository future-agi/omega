import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { WIDTH_QUERY } from "./chat/tui/sign-widths.js";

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
  at = computer(more),
) {
  return startProgram([process.execPath, CLI, ...args], at);
}

/** Omega typed at the prompt of a shell, as a person does. */
async function type(args: readonly string[], at: ReturnType<typeof computer>) {
  const shell = startProgram(["/bin/bash", "--noprofile", "--norc", "-i"], at);
  await shell.until("$ ");
  await shell.type(`${commandLine(args)}; echo "code $?."\r`);
  return shell;
}

const commandLine = (args: readonly string[]): string =>
  [process.execPath, CLI, ...args].map((word) => `'${word}'`).join(" ");

function startProgram(command: readonly string[], { work, env }: ReturnType<typeof computer>) {
  const child = spawn("python3", ["-I", BRIDGE, "100", "40", "--", ...command], { cwd: work, env });
  open.push(child);
  let written = "";
  child.stdout.on("data", (chunk: Buffer) => (written += chunk.toString("utf8")));
  child.stderr.resume();
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let from = 0;
  return {
    written: () => written,
    wait,
    /** Its exit code. */
    ended,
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
    async type(keys: string, ms = 200): Promise<void> {
      child.stdin.write(keys);
      await wait(ms);
    },
  };
}

describe("omega at a terminal", () => {
  it("alone it opens the chat, asks about the folder, and then how to connect a model; Esc gives the message box", async () => {
    const chat = start([]);
    await chat.until("shop");
    await chat.until("rust");
    await chat.until("Enter chooses");
    await chat.type("\r");
    // An Enter that comes before the question could be read is not taken, and the question says when to press again.
    const isAnswered = (): boolean => /Connect a model|Now press Enter once/u.test(chat.written());
    for (let at = 0; at < 100 && !isAnswered(); at += 1) await chat.wait(100);
    if (!chat.written().includes("Connect a model")) await chat.type("\r");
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
      for (const keys of ["\u001b[B", "\u001b[B", "\u001b[B", "\r"]) await setup.type(keys);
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
      const login = await type(["login", "openai"], own);
      await login.until("Paste your openai API key");
      await login.type(["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-"));
      await login.type("\r");
      await login.until("Stored openai API key");
      await login.until("omega doctor --online"); // the end of what it says
      // It is no choice of the person: a later default of Omega can take its place.
      const saved = readFileSync(path.join(own.env.HOME, ".omega", "config.json"), "utf8");
      expect(JSON.parse(saved)).toMatchObject({ backend: "openai" });
      expect(saved).not.toContain("astra");
      await login.until("Signed in. Enter starts the chat, Esc is for later.");
      await login.type("\u001b");
      await login.until("Type omega when you want to start.");
      await login.until("code 0.");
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
        await setup.until("Something else");
        for (const keys of [...Array<string>(6).fill("\u001b[B"), "\r"]) await setup.type(keys);
        await setup.until("Another service with its own address");
        await setup.type("\r");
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

describe("a sign-in", () => {
  const key = ["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-");
  const nobody = { OPENAI_BASE_URL: "http://127.0.0.1:9349/v1" };

  it("ends in the chat with Enter when somebody typed it", async () => {
    const setup = await type(["setup", "openai"], computer(nobody));
    await setup.until("Paste your openai API key");
    await setup.type(`${key}\r`);
    await setup.until("Signed in. Enter starts the chat, Esc is for later.");
    expect(setup.written()).not.toContain("Next: omega");
    await setup.type("\r");
    await setup.until("rust"); // the chat asks about the folder
  }, 120_000);

  it("ends as before for whatever waits for its end: a flag that answers, a script, npm run, a program with a terminal of its own", async () => {
    const own = computer(nobody);
    const flags = await type(["login", "openai", "--api-key", "--yes"], own);
    await flags.until("Paste your openai API key");
    await flags.type(`${key}\r`);
    await flags.until("code 0.");
    expect(flags.written()).not.toContain("Enter starts the chat");

    writeFileSync(path.join(own.work, "sign-in.sh"), `${commandLine(["login", "openai"])}\n`);
    const scripts = { "sign-in": "sh sign-in.sh && echo next" };
    writeFileSync(path.join(own.work, "package.json"), JSON.stringify({ scripts }));
    for (const line of ["sh sign-in.sh", "npm run sign-in"]) {
      const shell = startProgram(["/bin/bash", "--noprofile", "--norc", "-i"], own);
      await shell.until("$ ");
      await shell.type(`${line}; echo "code $?."\r`);
      await shell.until("Paste your openai API key");
      await shell.type(`${key}\r`);
      await shell.until("code 0.");
      expect(shell.written(), line).not.toContain("Enter starts the chat");
    }

    for (const command of [
      [process.execPath, CLI, "login", "openai"],
      ["/bin/sh", "-c", commandLine(["login", "openai"])],
    ]) {
      const robot = startProgram(command, own);
      await robot.until("Paste your openai API key");
      await robot.type(`${key}\r`);
      expect(await robot.ended, command[0]).toBe(0);
      expect(robot.written()).not.toContain("Enter starts the chat");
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

  it("the first line of a paste does not accept the terms, however short it is and however slowly the rest comes", async () => {
    const login = start(["login", "openai", "--oauth"]);
    await login.until("Type 'yes' to acknowledge");
    for (const [first, ...rest] of [["y\r", "echo 1\r"], ["y\r", "e"], ["a\r", "y\r"]] as const) {
      await login.type(first, 30);
      for (const more of rest) await login.type(more, 30);
      await login.until("Type 'yes' to acknowledge");
    }
    expect(login.written()).not.toContain("Open this URL");
    await login.type("no\r");
    await login.until("Not acknowledged; nothing changed.");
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
    await setup.until("Something else");
    for (const keys of [...Array<string>(6).fill("\u001b[B"), "\r"]) await setup.type(keys);
    await setup.until("Another service with its own address");
    await setup.type("\r");
    await setup.until("The address of the service");
    await setup.type(unknown.slice(0, 9));
    await setup.type(unknown.slice(9));
    await setup.type("\r");
    await setup.until("That looks like a key.");
    expectUnseen(setup.written(), unknown);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("while omega starts", () => {
  const body = "aB3dE5gH7jK9mN2pQ4rS6tU8".repeat(3);
  /** The first words are there, and the first screen is not. */
  const starting = async () => {
    const chat = start(["chat"]);
    while (!chat.written().includes("starting Omega")) await chat.wait(5);
    await chat.wait(60);
    return chat;
  };

  it("a key that is pasted too early is hidden, and the terminal itself writes nothing of it", async () => {
    const chat = await starting();
    await chat.type(`\u001b[200~sk-ant-${"api03-"}${body}\u001b[201~`);
    await chat.until("••••••");
    expect(chat.written()).not.toContain(body.slice(0, 8));
  }, 90_000);

  it("Ctrl-C ends it at once, before there is a screen", async () => {
    const chat = await starting();
    await chat.type("\u0003");
    await chat.ended;
    // The question how wide signs are holds this one too, and takes it back before anything is shown.
    expect(chat.written().replace(WIDTH_QUERY, "")).not.toContain("\u276f");
  }, 90_000);
});
