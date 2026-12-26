import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agreedEnvKey,
  optionsWithoutRefusedKeys,
  personChatChoice,
  readChatModelMemory,
  refuseEnvKey,
  rememberEnvKey,
  storedChatChoiceLine,
  withoutProviderKeys,
  withoutRefusedEnvKeys,
} from "../chat/unnamed-model.js";
import { chatCommand } from "../chat-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import {
  askEnvKeyQuestion,
  ENV_KEY_QUIET_MS,
  ENV_KEY_TYPING_MS,
  ENV_KEY_UNSEEN_MS,
  envKeyQuestion,
  envKeyToAsk,
  noteClosedSavedKeys,
} from "./env-key-question.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-env-key-question-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function place(extra: NodeJS.ProcessEnv = {}): {
  env: NodeJS.ProcessEnv;
  workspace: string;
  home: string;
} {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const home = path.join(root, ".omega");
  const workspace = path.join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace);
  return {
    home,
    workspace,
    env: { HOME: root, OMEGA_HOME: home, OPENAI_API_KEY: "fake-env-key", ...extra },
  };
}

describe("who is asked about a key in the environment", () => {
  const ask = (
    at: ReturnType<typeof place>,
    args: readonly string[] = [],
    io = {},
    terminal = true,
  ) => envKeyToAsk(["--workspace", at.workspace, ...args], { env: at.env, ...io }, terminal);

  it("a person at a terminal, in one line that names the provider and the variable, never the key", async () => {
    const at = place();
    const key = await ask(at);
    expect(key).toEqual({ vendor: "openai", envVar: "OPENAI_API_KEY" });
    expect(await ask(at, ["--no-tui"])).toEqual(key);
    expect(envKeyQuestion(key!, { ...at.env, OPENAI_MODEL: "x" })).toMatch(
      /^Found a key for OpenAI on this computer \(OPENAI_API_KEY\)\.$/u,
    );
    expect(envKeyQuestion(key!, at.env)).not.toContain("fake-env-key");
  });

  it("nobody else: no terminal, --json, a prompt argument, CI, a named route, another place, no question wanted", async () => {
    expect(await ask(place(), [], {}, false)).toBeUndefined();
    expect(await ask(place(), [], { oneShot: true })).toBeUndefined();
    expect(await ask(place(), [], { stdin: [] })).toBeUndefined();
    expect(await ask(place({ CI: "true" }))).toBeUndefined();
    expect(await ask(place({ OMEGA_CHAT_LIVE: "1" }))).toBeUndefined();
    expect(await ask(place({ OMEGA_DAEMON_URL: "http://127.0.0.1:9" }))).toBeUndefined();
    for (const args of [
      ["--json"],
      ["--backend", "echo"],
      ["--model", "echo"],
      ["--demo"],
      ["--no-onboarding"],
      ["--onboarding"],
      ["--workspace-server", "http://127.0.0.1:9"],
    ]) {
      expect(await ask(place(), args), args.join(" ")).toBeUndefined();
    }
  });

  it("not when a saved choice or a saved provider answers, nor without a key, nor for a local server's variable", async () => {
    const configured = place();
    writeFileSync(path.join(configured.home, "config.json"), '{"backend":"echo"}');
    expect(await ask(configured)).toBeUndefined();
    const saved = place();
    await new OmegaConnectStore({ dir: saved.home }).setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret("fake", "test"),
      source: "manual",
    });
    expect(await ask(saved)).toBeUndefined();
    expect(await ask(place({ OPENAI_API_KEY: " ", OLLAMA_API_KEY: "local" }))).toBeUndefined();
  });

  it("not when the saved keys can not be read: a yes would only end the start", async () => {
    const at = place();
    mkdirSync(path.join(at.home, "connect.json"));
    expect(await ask(at)).toBeUndefined();
    expect(await ask(at, ["--no-tui"])).toBeUndefined();
  });

  it("a yes is remembered for that variable: not asked again, and used where nothing else is named", async () => {
    const at = place();
    expect(rememberEnvKey(at.env, "OPENAI_API_KEY")).toBe(true);
    expect(await ask(at)).toBeUndefined();
    expect(storedChatChoiceLine((await personChatChoice([], at.env))!, "gpt")).toBe(
      "Using OpenAI (gpt) with the key in OPENAI_API_KEY.",
    );
    expect(await personChatChoice(["--backend", "echo"], at.env)).toBeUndefined();
    expect(await personChatChoice(["--backend=--groq"], at.env)).toBeUndefined();
    const other = {
      ...at,
      env: { ...at.env, OPENAI_API_KEY: undefined, GROQ_API_KEY: "fake-groq" },
    };
    expect(agreedEnvKey(other.env)).toBeUndefined();
    expect(await ask(other)).toEqual({ vendor: "groq", envVar: "GROQ_API_KEY" });
  });

  it("a no is remembered too: not asked again about that variable, and setup and the launch's model list do not get it", async () => {
    const at = place({ GROQ_API_KEY: "fake-groq" });
    refuseEnvKey(at.env, "OPENAI_API_KEY");
    expect(readChatModelMemory(at.env).refusedEnvKeys).toEqual(["OPENAI_API_KEY"]);
    expect(await ask(at)).toEqual({ vendor: "groq", envVar: "GROQ_API_KEY" });
    expect(withoutRefusedEnvKeys(at.env)).toEqual({ ...at.env, OPENAI_API_KEY: undefined });
    refuseEnvKey(at.env, "GROQ_API_KEY");
    expect(await ask(at)).toBeUndefined();
    expect(await personChatChoice([], at.env)).toBeUndefined();
  });

  it("after a no the setup guide does not offer that provider as ready; a saved one and another key stay ready", () => {
    const at = place({ GROQ_API_KEY: "fake-groq", ANTHROPIC_API_KEY: "fake-anthropic" });
    const options = [
      { vendor: "openai", configured: true, via: "env" },
      { vendor: "groq", configured: true, via: "env" },
      { vendor: "anthropic", configured: true, via: "connect" },
    ];
    expect(optionsWithoutRefusedKeys(options, at.env)).toBe(options);
    refuseEnvKey(at.env, "OPENAI_API_KEY");
    refuseEnvKey(at.env, "ANTHROPIC_API_KEY");
    expect(optionsWithoutRefusedKeys(options, at.env)).toEqual([
      { vendor: "openai", configured: false, via: "none" },
      options[1],
      options[2],
    ]);
  });

  it("a launch on no provider fetches its model list without any provider key, and with everything else", () => {
    const { env } = place({ GROQ_API_KEY: "fake-groq", OLLAMA_HOST: "127.0.0.1:1" });
    const { OPENAI_API_KEY: _openai, GROQ_API_KEY: _groq, ...rest } = env;
    expect(withoutProviderKeys(env)).toEqual(rest);
  });

  it("names the host when a base URL sends the key to another address", () => {
    const { env } = place({ OPENAI_BASE_URL: "https://proxy.example.com/v1" });
    expect(envKeyQuestion({ vendor: "openai", envVar: "OPENAI_API_KEY" }, env)).toContain(
      "Found a key for OpenAI at proxy.example.com on this computer",
    );
  });
});

describe("a chat with no model whose saved keys can not be read", () => {
  const note = async (at: ReturnType<typeof place>) => {
    let stderr = "";
    const closed = await noteClosedSavedKeys({
      env: at.env,
      stderr: { write: (text: string) => ((stderr += text), true) },
    });
    return { closed, stderr };
  };

  it("says nothing when the file is missing or can be read", async () => {
    const at = place();
    expect(await note(at)).toEqual({ closed: false, stderr: "" });
    writeFileSync(path.join(at.home, "connect.json"), "{}", { mode: 0o600 });
    expect(await note(at)).toEqual({ closed: false, stderr: "" });
  });

  it("names the file, the reason and the way out in one line", async () => {
    const broken = place();
    const file = path.join(broken.home, "connect.json");
    writeFileSync(file, "{", { mode: 0o600 });
    const { closed, stderr } = await note(broken);
    expect(closed).toBe(true);
    expect(stderr).toBe(
      `omega chat: your saved keys in ${file} cannot be read, so no AI model can be connected. Could not read ${file}: it is not valid JSON. Fix or remove the file to recover.\n`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "also for a mode others can read, and a file in place of the home",
    async () => {
      const open = place();
      writeFileSync(path.join(open.home, "connect.json"), "{}");
      chmodSync(path.join(open.home, "connect.json"), 0o644);
      expect((await note(open)).stderr).toMatch(/mode 644.*chmod 600 .*connect\.json\n$/u);
      const taken = place();
      rmSync(taken.home, { recursive: true });
      writeFileSync(taken.home, "");
      expect((await note(taken)).stderr).toMatch(
        /A file is in the place of a folder in this path: move it away\.\n$/u,
      );
    },
  );

  it("the chat goes on with the offline echo", async () => {
    const at = place();
    writeFileSync(path.join(at.home, "connect.json"), "{", { mode: 0o600 });
    let stdout = "";
    let stderr = "";
    const exitCode = await chatCommand(["--workspace", at.workspace], {
      env: at.env,
      stdin: (async function* () {
        yield "hello there";
      })(),
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
      isTty: false,
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Echo: hello there");
    expect(stderr.match(/your saved keys in/gu)).toHaveLength(1);
  });
});

const ASKED = "A key.\n❯ Use it\n  Choose something else\n";

describe("the one key press", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function asked() {
    const written: string[] = [];
    const modes: boolean[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      isRaw: false,
      setRawMode: (raw: boolean) => modes.push(raw),
      resume: () => undefined,
      pause: () => undefined,
    });
    let answer: string | undefined;
    void askEnvKeyQuestion("A key.", { stdin, write: (text) => written.push(text) }).then(
      (value) => (answer = value),
    );
    return {
      written,
      modes,
      stdin,
      press: (keys: string) => stdin.emit("data", Buffer.from(keys)),
      wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
      answer: () => answer,
    };
  }
  const visible = async () => {
    const question = asked();
    await question.wait(ENV_KEY_QUIET_MS + ENV_KEY_UNSEEN_MS + 1);
    return question;
  };

  it("Enter is yes, Esc is no, Ctrl-C leaves; the terminal mode is put back", async () => {
    for (const [keys, answer] of [
      ["\r", "yes"],
      ["\n", "yes"],
      ["\u001b", "no"],
      ["\u0003", "leave"],
    ] as const) {
      const question = await visible();
      question.press(keys);
      await question.wait(100);
      expect(question.answer(), JSON.stringify(keys)).toBe(answer);
      expect(question.modes).toEqual([true, false]);
      expect(question.stdin.listenerCount("data")).toBe(0);
    }
  });

  it("Down marks the other line and Enter takes it, Up goes back; what stays says what was chosen", async () => {
    const moved = "\u001b[2A\r\u001b[J";
    const question = await visible();
    question.press("\u001b[B");
    question.press("\u001b[B");
    expect(question.written).toEqual([ASKED, `${moved}  Use it\n❯ Choose something else\n`]);
    question.press("\r");
    await question.wait(1);
    expect(question.answer()).toBe("no");
    const back = await visible();
    for (const keys of ["\u001bOB", "\u001bOA", "\r"]) back.press(keys);
    await back.wait(1);
    expect(back.answer()).toBe("yes");
    const escaped = await visible();
    escaped.press("\u001b");
    await escaped.wait(100);
    expect(escaped.written.at(-1)).toContain("❯ Choose something else");
  });

  it("an Enter typed before the question is shown, or as it appears, does not answer it", async () => {
    const question = asked();
    question.press("\r");
    await question.wait(ENV_KEY_QUIET_MS - 10);
    question.press("\r"); // still typing: the question waits for quiet
    await question.wait(ENV_KEY_QUIET_MS - 10);
    expect(question.written).toEqual([]);
    await question.wait(20);
    expect(question.written).toEqual([ASKED]);
    question.press("\r");
    await question.wait(ENV_KEY_TYPING_MS + 1);
    expect(question.answer()).toBeUndefined();
    question.press("\r");
    await question.wait(1);
    expect(question.answer()).toBe("yes");
  });

  it("after a message typed before the question, an Enter soon after it appears is not a yes; after a pause it is", async () => {
    const question = asked();
    for (const letter of "hello") question.press(letter);
    await question.wait(ENV_KEY_QUIET_MS + 1);
    expect(question.written).toEqual([ASKED]);
    await question.wait(600);
    question.press("\r");
    await question.wait(1);
    expect(question.answer()).toBeUndefined();
    await question.wait(ENV_KEY_TYPING_MS + 1);
    question.press("\r");
    await question.wait(1);
    expect(question.answer()).toBe("yes");
  });

  it("an arrow key, whole or in two parts, a letter and a paste with a line end are not answers", async () => {
    const question = await visible();
    for (const keys of ["\u001b[A", "y", "hello\r"]) question.press(keys);
    question.press("\u001b");
    question.press("[A");
    await question.wait(500);
    expect(question.answer()).toBeUndefined();
  });

  it("the Enter that ends a message typed over the question is not a yes; after a pause it is", async () => {
    const question = asked();
    for (const letter of "what is in here now please") {
      question.press(letter);
      await question.wait(230); // the 150 ms quiet falls between two letters, so the question appears while they type
    }
    question.press("\r");
    await question.wait(1);
    expect(question.written).toEqual([ASKED]);
    expect(question.answer()).toBeUndefined();
    question.press("\u001b"); // still within the pause
    await question.wait(200);
    expect(question.answer()).toBeUndefined();
    await question.wait(ENV_KEY_TYPING_MS);
    question.press("\r");
    await question.wait(1);
    expect(question.answer()).toBe("yes");
  });
});
