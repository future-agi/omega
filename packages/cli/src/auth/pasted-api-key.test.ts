import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeInteractivePrompt,
  loginCommand,
  readLine,
  type AuthCommandIo,
} from "../auth-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import {
  incompleteApiKeyReason,
  keyUnlessStored,
  misplacedApiKey,
  pastedApiKey,
  pasteHint,
} from "./pasted-api-key.js";

const KEY = "sk-test-not-real-0000000000WXYZ";

describe("pastedApiKey", () => {
  it.each([
    ["spaces and a line end", `  ${KEY} \t\r\n`],
    ["double quotes", `"${KEY}"`],
    ["single quotes", `'${KEY}'`],
    ["quotes of a word processor", `\u201C${KEY}\u201D`],
    ["a .env line", `OPENAI_API_KEY=${KEY}`],
    ["a .env line with quotes", `OPENAI_API_KEY="${KEY}"`],
    ["a cmd line", `set OPENAI_API_KEY=${KEY}`],
    ["a PowerShell line", `$env:OPENAI_API_KEY = "${KEY}"`],
    ["a shell line", `export GITHUB_TOKEN=${KEY}`],
    ["a header", `Bearer ${KEY}`],
    ["a byte order mark", `\uFEFF${KEY}\u200B`],
  ])("takes the key out of %s", (_label, raw) => {
    expect(pastedApiKey(raw)).toBe(KEY);
  });

  it("leaves a key alone that only looks unusual", () => {
    for (const key of [
      "abc=",
      "AbC+/dEf==",
      "TOKENab==",
      'a"b',
      '{"type":"service_account","private_key":"x"}',
    ])
      expect(pastedApiKey(key)).toBe(key);
  });

  it("knows a key that is not whole, but judges no path and no local server", () => {
    for (const key of ["sk-\u2026abcd", "sk-***abcd", "sk-...abcd", "sk-abc def"]) {
      expect(incompleteApiKeyReason("openai", key), key).toBeDefined();
      expect(incompleteApiKeyReason("ollama", key), key).toBeUndefined();
    }
    expect(incompleteApiKeyReason("openai", KEY)).toBeUndefined();
    expect(incompleteApiKeyReason("vertex", "C:\\Users\\someone\\my key.json")).toBeUndefined();
  });
});

describe("omega login with a pasted key", () => {
  let home: string;
  let printed: string[];
  let sent: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-paste-"));
    printed = [];
    sent = [];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const stored = async (): Promise<string | undefined> =>
    (await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.secret.reveal();
  /** A stand-in vendor that accepts only {@link KEY}. */
  const io = (answers: string[], extra: Partial<AuthCommandIo> = {}): AuthCommandIo => ({
    stdout: { write: (text) => (printed.push(text), true) },
    env: {},
    store: new OmegaConnectStore({ dir: home }),
    isTty: true,
    keyAttempts: 3,
    prompt: async () => answers.shift() ?? "",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string>).authorization!.replace("Bearer ", "");
      sent.push(key);
      return new Response(
        key === KEY ? "{}" : '{"error":{"message":"Incorrect API key provided."}}',
        { status: key === KEY ? 200 : 401 },
      );
    }) as typeof fetch,
    ...extra,
  });

  it("asks again after an empty, a shortened and a refused key", async () => {
    expect(await loginCommand(["openai"], io(["", `"${KEY}"`]))).toBe(0);
    expect(printed.join("")).toContain(pasteHint());
    expect(sent).toEqual([KEY]);
    expect(await stored()).toBe(KEY);
    expect(await loginCommand(["openai"], io(["sk-\u2026WXYZ", "sk-wrong", KEY]))).toBe(0);
    expect(sent).toEqual([KEY, "sk-wrong", KEY]);
    expect(printed.join("")).toContain("This is not the whole key");
    expect(printed.join("")).not.toContain("offline");
  });

  it("stops at Enter and after three refused keys, with exit 1 and nothing stored", async () => {
    expect(await loginCommand(["openai"], io(["sk-wrong", "", KEY]))).toBe(1);
    const answers = ["sk-wrong1", "sk-wrong2", "sk-wrong3", KEY];
    expect(await loginCommand(["openai"], io(answers))).toBe(1);
    expect(answers).toEqual([KEY]);
    expect(await stored()).toBeUndefined();
  });

  it("asks a caller's own prompt once, as before", async () => {
    const answers = ["sk-wrong", KEY];
    const { keyAttempts: _absent, ...once } = io(answers);
    expect(await loginCommand(["openai"], once)).toBe(1);
    expect(answers).toEqual([KEY]);
  });

  it.each([[["openai", KEY]], [["openai", "--api-key", KEY]], [["--openai", KEY]]])(
    "uses the key typed in %j without a question",
    async (args) => {
      const { prompt: _none, ...script } = io([], { isTty: false });
      expect(await loginCommand(args, script)).toBe(0);
      expect(await stored()).toBe(KEY);
      expect(printed.join("")).not.toContain(KEY);
    },
  );

  it.each([
    ["an address", ["openai", "https://api.mycompany.example.com/v1"]],
    ["an email", ["openai", "someone@mycompany.example.com"]],
    ["a file", ["openai", "/Users/someone/Downloads/OpenAI-key-2.txt"]],
    ["a model", ["openai", "Meta-Llama-3.1-70B-Instruct"]],
    ["the name of a variable", ["openai", "OPENAI_API_KEY_PRODUCTION"]],
    ["a word after --api-key", ["openai", "--api-key", "someone@mycompany.example.com"]],
  ])("takes %s for no key: a stored key is unchanged", async (_label, args) => {
    const { prompt: _none, ...script } = io([], { isTty: false });
    expect(await loginCommand(["openai", "--key", KEY], script)).toBe(0);
    sent.length = 0;
    expect(await loginCommand(args, script)).toBe(1);
    expect(sent).toEqual([]);
    expect(await stored()).toBe(KEY);
  });

  // Long names in one piece, and a key of a vendor that gives its keys no first letters: no shape tells them apart.
  const UNMARKED = [
    "my_OpenAI_key_file_2024_backup",
    "Llama3170BInstructVersion2024",
    "gsk_My_Groq_Key_File_2024_backup",
    "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF",
  ];
  const AGAIN = "sk-test-not-real-1111111111WXYZ";
  /** The vendor can not be reached: a key is stored unverified, so only the command itself can keep the old one. */
  const offline = (): AuthCommandIo => {
    const { prompt: _none, ...script } = io([], {
      isTty: false,
      fetch: (async () => {
        sent.push("called");
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    return script;
  };

  it.each(UNMARKED.flatMap((word) => [[["openai", word]], [["openai", "--api-key", word]]]))(
    "%j leaves a stored key as it is, with exit 1",
    async (args) => {
      expect(await loginCommand(["openai", "--key", KEY], io([]))).toBe(0);
      sent.length = 0;
      printed.length = 0;
      expect(await loginCommand(args, offline())).toBe(1);
      expect(await stored()).toBe(KEY);
      expect(sent).toEqual([]);
      expect(printed.join("")).toContain("No API key provided");
      expect(printed.join("")).not.toContain(args.at(-1));
    },
  );

  it("asks for the key at a terminal when such a word is typed and a key is stored", async () => {
    expect(await loginCommand(["openai", "--key", KEY], io([]))).toBe(0);
    const answers = [""];
    expect(await loginCommand(["openai", UNMARKED[0]!], io(answers, { keyAttempts: 1 }))).toBe(1);
    expect(answers).toEqual([]);
    expect(await stored()).toBe(KEY);
  });

  it("replaces a stored key by a typed one that starts like a key, or that comes with --key", async () => {
    expect(await loginCommand(["openai", "--key", KEY], io([]))).toBe(0);
    expect(await loginCommand(["openai", AGAIN], offline())).toBe(0);
    expect(await stored()).toBe(AGAIN);
    expect(await loginCommand(["openai", "--key", UNMARKED[3]!], offline())).toBe(0);
    expect(await stored()).toBe(UNMARKED[3]);
  });

  it("takes a typed key without known first letters when nothing is stored for that vendor", async () => {
    expect(await loginCommand(["openai", "--key", KEY], io([]))).toBe(0);
    expect(await loginCommand(["mistral", UNMARKED[3]!], offline())).toBe(0);
    const { credentials } = await new OmegaConnectStore({ dir: home }).load();
    expect(credentials.mistral?.secret.reveal()).toBe(UNMARKED[3]);
    expect(credentials.openai?.secret.reveal()).toBe(KEY);
    expect(printed.join("")).not.toContain(UNMARKED[3]);
  });

  it("keeps a stored key of the Anthropic Console, and one in a file that can not be read", async () => {
    expect(await loginCommand(["claude", "--key", KEY], offline())).toBe(0);
    sent.length = 0;
    expect(await loginCommand(["claude", UNMARKED[0]!], offline())).toBe(1);
    const { credentials } = await new OmegaConnectStore({ dir: home }).load();
    expect(credentials.anthropic?.secret.reveal()).toBe(KEY);
    expect(sent).toEqual([]);
    const isStored = async () => Promise.reject(new Error("not readable"));
    expect(await keyUnlessStored(UNMARKED[0], isStored)).toBeUndefined();
    expect(await keyUnlessStored(KEY, isStored)).toBe(KEY);
  });

  it.each([
    "sk-proj-x1",
    "sk-ant-api03-x1",
    "csk-x1",
    "xai-x1",
    "pplx-x1",
    "nvapi-x1",
    "AIzaX1",
    "gsk_X1",
    "hf_X1",
    "fw_X1",
    "tgp_v1_x1",
  ])("knows the first letters of %s", async (word) => {
    expect(await keyUnlessStored(word, async () => true)).toBe(word);
  });

  it.each(["azure", "copilot", "gitlab", "openai-chatgpt", "opencode", "vertex", "ollama"])(
    "takes a word typed after %s only with --api-key",
    (name) => {
      const vendor = vendorForBackend(name);
      expect(misplacedApiKey(vendor, [name, KEY], [], vendorForBackend)).toBeUndefined();
      expect(misplacedApiKey(vendor, [name, "--api-key", KEY], [], vendorForBackend)).toBe(KEY);
    },
  );

  it("keeps the ChatGPT credential when an email is typed after its name", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "openai-chatgpt",
      authMode: "apiKey",
      secret: new RedactedSecret(KEY, "test"),
    });
    const { prompt: _none, ...script } = io([], { isTty: false });
    expect(
      await loginCommand(["openai-chatgpt", "someone@mycompany.example.com"], script),
    ).not.toBe(0);
    expect((await store.load()).credentials["openai-chatgpt"]?.secret.reveal()).toBe(KEY);
  });

  it("needs no key for a local server", async () => {
    expect(await loginCommand(["ollama"], io([""]))).toBe(0);
    expect(printed.join("")).toContain("omega chat --backend ollama");
    expect(sent).toEqual([]);
  });
});

describe("the hidden prompt", () => {
  it("reads a key that comes with a line end before it, and never shows it", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
    const shown: string[] = [];
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((text) => (shown.push(String(text)), true));
    try {
      const first = readLine("Key: ", { masked: true });
      input.write(`\r\n${KEY}\r\n`);
      expect(await first).toBe(KEY);
      const second = readLine("Key: ", { masked: true });
      input.write(`\r${KEY}`);
      setTimeout(() => input.write("\r"), 120);
      expect(await second).toBe(KEY);
      const third = readLine("Key: ", { masked: true });
      input.write("\r");
      expect(await third).toBe("");
      // A slow paste: the line end, then the key in two pieces, then Enter, each after the prompt has gone quiet.
      const slow = readLine("Key: ", { masked: true });
      input.write(`\r${KEY.slice(0, 12)}`);
      await new Promise((resolve) => setTimeout(resolve, 400));
      input.write(KEY.slice(12));
      await new Promise((resolve) => setTimeout(resolve, 400));
      input.write("\r");
      expect(await slow).toBe(KEY);
    } finally {
      closeInteractivePrompt();
      write.mockRestore();
      Object.defineProperty(process, "stdin", stdin);
    }
    expect(shown.join("")).toContain("Key: ");
    expect(shown.join("")).not.toContain("0123456789");
  });
});
