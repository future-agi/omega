import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxNetworkNoneHostInput } from "@omega/core";
import { PromptInterruptedError } from "../auth-command.js";
import { setupCommand } from "../setup-command.js";
import { noSetupKeyEntered, setupAnswerVendor, unknownSetupAnswer } from "./setup-answers.js";
import { OmegaConnectStore } from "./store.js";

const WINDOWS_WITHOUT_DOCKER: SandboxNetworkNoneHostInput = {
  platform: "win32",
  probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }),
};

let home: string;
let workspace: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-setup-answers-"));
  workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-answers-ws-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

/** `omega setup` at a terminal: the answers in turn, then `end`. */
async function setup(
  answers: readonly string[],
  options: {
    args?: readonly string[];
    env?: NodeJS.ProcessEnv;
    end?: "EOF" | "SIGINT";
    isTty?: boolean;
  } = {},
): Promise<{ code: number; text: string; asked: string[] }> {
  const out: string[] = [];
  const asked: string[] = [];
  const left = [...answers];
  const code = await setupCommand(options.args ?? [], {
    stdout: { write: (chunk: string) => (out.push(chunk), true) },
    env: { OMEGA_HOME: home, OMEGA_TELEMETRY: "0", ...options.env },
    store: new OmegaConnectStore({ dir: home }),
    workspaceRoot: workspace,
    isTty: options.isTty ?? true,
    sandboxNetworkHost: WINDOWS_WITHOUT_DOCKER,
    locateClaudeCode: () => ({ ok: false, reason: "not installed" }) as never,
    ...(options.isTty === false
      ? {}
      : {
          prompt: async (question: string) => {
            asked.push(question);
            const answer = left.shift();
            if (answer === undefined) throw new PromptInterruptedError(options.end ?? "EOF");
            return answer;
          },
        }),
    fetch: (async (_url: string | URL, init?: RequestInit) =>
      String(new Headers(init?.headers).get("authorization")).includes("good")
        ? Response.json({ data: [] })
        : Response.json(
            { error: { message: "Incorrect API key provided" } },
            { status: 401 },
          )) as unknown as typeof fetch,
  });
  return { code, text: out.join(""), asked };
}

function writeInitProject(): void {
  writeFileSync(
    path.join(workspace, "omega.agent.json"),
    JSON.stringify({
      id: "a",
      model: "echo",
      sandbox: { mode: "local", root: ".", network: "none" },
    }),
  );
}

const storedVendors = (): string[] => {
  const file = path.join(home, "connect.json");
  return existsSync(file)
    ? Object.keys((JSON.parse(readFileSync(file, "utf8")) as { credentials: object }).credentials)
    : [];
};

describe("omega setup asks again after a mistake", () => {
  it("an answer that is no vendor: says so, asks again, and stores the key given then", async () => {
    const run = await setup(["1", "groq", "good-key"]);
    expect(run.code).toBe(0);
    expect(run.text).toContain("Unknown vendor. ");
    expect(run.text).toContain("Next: omega chat");
    expect(storedVendors()).toEqual(["groq"]);
  });

  it("a refused key: asks for the same vendor's key again and names where to get one", async () => {
    const run = await setup(["groq", "bad-key", "good-key"]);
    expect(run.code).toBe(0);
    expect(run.asked.filter((question) => question.startsWith("Configure which?"))).toHaveLength(1);
    expect(
      run.asked.filter((question) => question.startsWith("Paste your groq API key")),
    ).toHaveLength(2);
    expect(run.text).toContain("Rejected groq API key (HTTP 401: Incorrect API key provided)");
    expect(run.text).toContain("https://console.groq.com/keys");
    expect(storedVendors()).toEqual(["groq"]);
  });

  it("no key, then another vendor", async () => {
    const run = await setup(["groq", "", "mistral", "good-key"]);
    expect(run.code).toBe(0);
    expect(run.text).toContain("No key entered; nothing stored.");
    expect(storedVendors()).toEqual(["mistral"]);
  });

  it("--provider asks again after a refused key, for that vendor only; an empty answer ends it as before", async () => {
    const run = await setup(["bad-key", "good-key"], { args: ["--provider", "groq"] });
    expect(run.code).toBe(0);
    expect(run.asked).toHaveLength(2);
    expect(run.asked.every((question) => question.startsWith("Paste your groq API key"))).toBe(
      true,
    );
    const empty = await setup([""], { args: ["--provider", "mistral"] });
    expect(empty.code).toBe(1);
    expect(empty.asked).toHaveLength(1);
  });

  it("leaving after a mistake keeps its exit code: Enter, a closed terminal, and Ctrl-C as before", async () => {
    const left = await setup(["notavendor", ""]);
    expect(left.code).toBe(2);
    expect(left.text).toContain("Nothing set up.");
    expect((await setup(["notavendor"])).code).toBe(2);
    expect((await setup(["groq", "bad-key"])).code).toBe(1);
    expect((await setup(["notavendor"], { end: "SIGINT" })).code).toBe(130);
    expect((await setup([""])).code).toBe(0);
    expect(storedVendors()).toEqual([]);
  });

  it("an answer that repeats by itself ends after twenty mistakes", async () => {
    const run = await setup(Array.from({ length: 40 }, () => "notavendor"));
    expect(run.code).toBe(2);
    expect(run.asked).toHaveLength(20);
  });
});

describe("omega setup in a project whose shell cannot run on this computer", () => {
  it("connects a model all the same, and says which part does not work", async () => {
    writeInitProject();
    const run = await setup(["groq", "good-key"]);
    expect(run.code).toBe(0);
    expect(storedVendors()).toEqual(["groq"]);
    expect(run.text).not.toContain("Not ready to chat");
    expect(run.text).toContain("Shell commands are refused in this project");
    expect(run.text).toContain("omega doctor sandbox");
  });

  it("says nothing about a sandbox when no model was connected", async () => {
    writeInitProject();
    const run = await setup([""]);
    expect(run.code).toBe(0);
    expect(run.text).not.toContain("Shell commands are refused");
  });

  it("with a model connected already: exit 0, what does not work, and the command that chats", async () => {
    writeInitProject();
    const run = await setup([], { env: { GROQ_API_KEY: "gsk-fake" } });
    expect(run.code).toBe(0);
    expect(run.asked).toEqual([]);
    expect(run.text).not.toContain("Not ready to chat");
    expect(run.text).toContain("Shell commands are refused in this project");
    expect(run.text).toContain(
      "you can still chat, without shell commands: omega chat --backend groq",
    );
  });

  it("--json and a run without a terminal are as they were", async () => {
    writeInitProject();
    const json = await setup([], { args: ["--json"] });
    expect(json.code).toBe(1);
    expect(
      (JSON.parse(json.text) as { setupOnboarding: { status: string } }).setupOnboarding.status,
    ).toBe("sandbox-blocked");
    const piped = await setup([], { isTty: false });
    expect(piped.code).toBe(1);
    expect(piped.text).toContain("Not ready to chat");
    expect(piped.text).not.toContain("you can still chat");
  });
});

describe("omega setup says what a new person can not know", () => {
  it("names a few vendors right above the first question", async () => {
    const run = await setup([""]);
    expect(run.text).toContain(
      "Type one name and press Enter: openai, anthropic, google or openrouter",
    );
  });

  it("omega setup openai asks for that vendor's key at once", async () => {
    const run = await setup(["good-key"], { args: ["groq"] });
    expect(run.code).toBe(0);
    expect(run.asked).toEqual(["Paste your groq API key (input hidden): "]);
    expect(run.text).toContain("Nothing appears while you type or paste the key");
    const other = await setup(["good-key"], { args: ["mistral"] }); // groq is connected now
    expect(other.code).toBe(0);
    expect(storedVendors()).toEqual(["groq", "mistral"]);
  });

  it("reads an answers file as Windows PowerShell writes it", async () => {
    const file = path.join(workspace, "answers.json");
    writeFileSync(
      file,
      Buffer.from(`\uFEFF${JSON.stringify({ backend: "ollama", model: "qwen3" })}\r\n`, "utf16le"),
    );
    const run = await setup([], { args: ["--answers", "answers.json", "--dry-run"] });
    expect(run.text).not.toContain("could not read setup answers");
    expect(run.code).toBe(0);
  });

  it.each([
    ["{backend:ollama}", true],
    ["'{backend:ollama}'", true],
    ["missing.json", false],
  ])("--answers %s: names a file only when a shell broke the JSON", async (raw, hint) => {
    const run = await setup([], { args: ["--answers", raw, "--dry-run"] });
    expect(run.code).toBe(1);
    expect(run.text).toContain("could not read setup answers");
    expect(run.text.includes("save it in a file such as answers.json")).toBe(hint);
  });
});

describe("what people answer", () => {
  it.each([
    ["OpenAI API key", "openai"],
    ["openai key", "openai"],
    ["ChatGPT", "openai"],
    ["open ai", "openai"],
    ["Google Gemini", "google"],
    ["Open Router", "openrouter"],
    ["GitHub Copilot", "github-copilot"],
    ["claude", "anthropic"],
    ["lm studio", "lmstudio"],
    ["azure openai", "azure"],
  ])("%s", (answer, vendor) => expect(setupAnswerVendor(answer)).toBe(vendor));

  it.each(["1", "yes", "api key", "my own model", "bedrock"])("%s names no vendor", (answer) =>
    expect(setupAnswerVendor(answer)).toBeUndefined(),
  );

  it('"claude code" is the local Claude Code, as claude-code is', async () => {
    expect((await setup(["Claude Code", ""])).text).not.toContain("Unknown vendor");
  });

  it("a typo names the vendor meant, and a pasted key is never printed", () => {
    const typo = unknownSetupAnswer("antropic");
    expect(typo).toContain("Did you mean anthropic?");
    expect(typo).not.toContain("antropic"); // what was typed is never repeated: it can be a secret of any shape
    const key = `sk-${"proj"}-${"a1B2".repeat(10)}`;
    expect(unknownSetupAnswer(key)).toBe(
      "That looks like an API key. Type the name of its vendor first (for example openai); the key is asked for next.\n",
    );
  });

  it("no key: the right-click hint is for Windows only", () => {
    expect(noSetupKeyEntered("win32")).toContain("right-click");
    expect(noSetupKeyEntered("linux")).toBe("No key entered; nothing stored.\n");
  });
});
