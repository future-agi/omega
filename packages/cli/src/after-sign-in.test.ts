import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { chatArgsFor, enterStarts, isTypedCommand, thenChat } from "./after-sign-in.js";
import { type AuthCommandIo, authCommand } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { setupCommand } from "./setup-command.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-after-sign-in-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the question after a sign-in", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  function terminal() {
    const raw: boolean[] = [];
    const input = Object.assign(new EventEmitter(), {
      isRaw: false,
      setRawMode: (mode: boolean) => raw.push(mode),
      resume: () => undefined,
      pause: () => undefined,
    });
    const output = Object.assign(new EventEmitter(), { write: () => true });
    return { input, output, raw };
  }

  it("is answered by Enter with the chat, and by Esc, Ctrl+C, Ctrl+D and a closed terminal with later", async () => {
    for (const [keys, starts] of [
      ["\r", true],
      ["\u001b", false],
      ["\u0003", false],
      ["\u0004", false],
    ] as const) {
      const { input, output, raw } = terminal();
      const answer = enterStarts({ input, output });
      await pause(350);
      input.emit("data", "what? ");
      input.emit("data", "\u001b[A");
      input.emit("data", keys);
      expect(await answer, JSON.stringify(keys)).toBe(starts);
      expect(raw).toEqual([true, false]);
      expect(input.listenerCount("data")).toBe(0);
    }
    const { input, output } = terminal();
    const answer = enterStarts({ input, output });
    input.emit("end");
    expect(await answer).toBe(false);
  });

  it("does not take the Enter that came with the key", async () => {
    const { input, output } = terminal();
    let answered: boolean | undefined;
    const answer = enterStarts({ input, output }).then((starts) => (answered = starts));
    input.emit("data", "\r");
    await pause(50);
    input.emit("data", "\r");
    await pause(350);
    expect(answered).toBeUndefined();
    input.emit("data", "\u001b");
    expect(await answer).toBe(false);
  });

  /** Asks for process 7 among these: `pid parent group front command`. */
  const isTyped = (...rows: readonly string[]): boolean => {
    const processes = rows.map((row) => {
      const [pid, parent, group, front, ...command] = row.split(" ");
      return {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        front: Number(front),
        command: command.join(" "),
      };
    });
    return isTypedCommand(7, (pid) => {
      const row = processes.find((one) => one.pid === pid);
      if (row === undefined) throw new Error("no such process");
      return row;
    });
  };

  it("is for a command that somebody typed at the prompt of a shell", () => {
    for (const shell of [
      "-zsh",
      "-bash",
      "bash",
      "/bin/bash --norc -i",
      "/usr/bin/zsh -il",
      "bash --init-file /opt/Some Editor/shell.sh",
      "/bin/bash --rcfile /tmp/rc -i",
      "/usr/bin/fish --init-command source /x/shell.fish -l",
      "nu",
    ])
      expect(isTyped("7 3 7 7 omega login", `3 1 3 7 ${shell}`), shell).toBe(true);
    for (const leader of [
      "npm exec @future-agi/omega login groq",
      "npm exec @future-agi/omega@latest setup",
      "npm exec omega setup",
      "omega-launcher",
    ])
      expect(isTyped("7 5 5 5 omega", `5 3 5 5 ${leader}`, "3 1 3 5 -zsh"), leader).toBe(true);
  });

  it("is not for a command that another program runs", () => {
    // A line of a script, also of one that gives every line a group of its own.
    expect(isTyped("7 5 5 5 omega", "5 3 5 5 /bin/bash ./setup.sh", "3 1 3 5 -zsh")).toBe(false);
    for (const shell of [
      "/bin/bash ./setup.sh",
      "bash -c omega login; next",
      "zsh -ic omega login",
    ])
      expect(isTyped("7 5 7 7 omega", `5 3 5 7 ${shell}`, "3 1 3 7 -zsh"), shell).toBe(false);
    // Another program in front of it, which goes on when it ends.
    for (const leader of [
      "npm run setup",
      "npm install",
      "npm exec",
      "npm exec create-shop my-shop",
      "npm exec not-omega login",
      "node s.js",
      "make",
      "-zsh",
    ])
      expect(isTyped("7 5 5 5 omega", `5 3 5 5 ${leader}`, "3 1 3 5 -zsh"), leader).toBe(false);
    // Alone at a terminal that a program made for it, as expect, ssh -t and a window manager do.
    for (const maker of ["python3 robot.py", "expect", "sshd: me@pts/1", "tmux", "/sbin/init"])
      expect(isTyped("7 5 7 7 omega", `5 1 5 -1 ${maker}`), maker).toBe(false);
    // In the background, with a group whose leader has ended, and where the system does not tell.
    expect(isTyped("7 3 7 3 omega", "3 1 3 3 -zsh")).toBe(false);
    expect(isTyped("7 3 5 5 omega", "3 1 3 5 -zsh")).toBe(false);
    expect(isTyped("7 3 7 7 omega")).toBe(false);
    expect(isTyped()).toBe(false);
  });

  it("is not asked without a terminal, and the command is told so and keeps its exit code", async () => {
    const told: unknown[] = [];
    for (const code of [0, 1, 2, 130])
      expect(
        await thenChat(["login", "openai"], async (onConnected) => {
          told.push(onConnected);
          return code;
        }),
      ).toBe(code);
    expect(told).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("the chat that starts", () => {
  const settings = (chat: object | undefined): NodeJS.ProcessEnv => {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const omega = path.join(home, ".omega");
    mkdirSync(omega);
    if (chat !== undefined) writeFileSync(path.join(omega, "config.json"), JSON.stringify(chat));
    return { HOME: home, OMEGA_HOME: omega };
  };
  const at = path.join(scratch, "no-project");

  it("answers with what was just connected, also when every other chat uses another provider", () => {
    expect(chatArgsFor("groq", at, settings({ backend: "groq" }))).toEqual([]);
    expect(chatArgsFor("openai", at, settings({ backend: "codex" }))).toEqual([]);
    expect(chatArgsFor("groq", at, settings({ backend: "openai" }))).toEqual(["--backend", "groq"]);
    expect(chatArgsFor("my-service", at, settings({ backend: "my-service" }))).toEqual([]);
    expect(chatArgsFor("groq", at, settings(undefined))).toEqual(["--backend", "groq"]);
    expect(chatArgsFor(undefined, at, settings({ backend: "openai" }))).toEqual([]);
  });
});

describe("a command says what it connected", () => {
  const key = ["sk", "proj", "MADEUP0123456789madeup0123456789"].join("-");
  /** Runs it for a person who pastes the key and says yes to the terms. */
  const run = async (
    command: (args: readonly string[], io: AuthCommandIo) => Promise<number>,
    args: readonly string[],
    isAskedAfter = true,
  ) => {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const said: string[] = [];
    const connected: (string | undefined)[] = [];
    const code = await command(args, {
      stdout: { write: (text) => said.push(text) > 0 },
      stderr: { write: (text) => said.push(text) > 0 },
      env: { HOME: home, OMEGA_HOME: home },
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: home,
      isTty: true,
      prompt: async (question) => (question.startsWith("Paste") ? key : "yes"),
      fetch: async () => Response.json({ object: "list", data: [] }),
      readCopilot: async () => ({
        ok: true,
        credential: {
          vendor: "github-copilot",
          authMode: "oauth",
          secret: new RedactedSecret("gho-made-up", "github-copilot-oauth"),
          source: "reuse",
        },
      }),
      ...(isAskedAfter ? { onConnected: (backend) => connected.push(backend) } : {}),
    });
    return { code, connected, said: said.join("") };
  };

  it("when it asked for the key or the sign-in itself", async () => {
    expect(await run(authCommand, ["login", "--openai", "--api-key"])).toMatchObject({
      code: 0,
      connected: ["openai"],
    });
    expect(await run(authCommand, ["login", "--github-copilot", "--reuse"])).toMatchObject({
      code: 0,
      connected: ["github-copilot"],
    });
  });

  it("and not when a script gave all of it", async () => {
    const args = ["login", "--openai", "--api-key", "--key", key];
    expect(await run(authCommand, args)).toMatchObject({ code: 0, connected: [] });
  });

  it("omega setup names the next command only where no question follows", async () => {
    const asked = await run(setupCommand, ["openai"]);
    expect(asked).toMatchObject({ code: 0, connected: ["openai"] });
    expect(asked.said).toMatch(/Ready\. Model: \S+ \(change with \/model\)\.\n$/u);
    const plain = await run(setupCommand, ["openai"], false);
    expect(plain.said).toMatch(/Ready\. Model: \S+ \(change with \/model\)\. Next: omega chat\n$/u);
  });
});
