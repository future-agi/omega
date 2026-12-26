import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  chooseSetupWay,
  companyLines,
  isKeyNotAddress,
  planLines,
  serviceAddress,
  setupWayLines,
  withoutPlaces,
  type SetupWay,
  type SetupWaysHost,
} from "./setup-connect.js";
import { linesFor, type Filled, type ListLine, type Picked } from "./setup-list.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-setup-connect-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const BACK = Symbol("Esc");
/** An answer: the words of a line, a text for a field, or Esc. */
type Said = string | typeof BACK;

/** Answers the screens one after the other and writes down what each of them showed. */
async function ask(
  said: readonly Said[],
  host: Partial<SetupWaysHost> = {},
): Promise<{ readonly way: SetupWay; readonly shown: readonly string[] }> {
  const left = [...said];
  const shown: string[] = [];
  const next = (): Said => {
    const one = left.shift();
    if (one === undefined) throw new Error(`no answer left at: ${shown.at(-1)}`);
    return one;
  };
  const way = await chooseSetupWay({
    env: { OMEGA_HOME: path.join(scratch, "home"), HOME: scratch },
    workspaceRoot: scratch,
    found: [],
    local: [],
    knowsTerms: () => true,
    fetch: async () => {
      throw new Error("nobody may be asked here");
    },
    ...host,
    screens: {
      pick: async <T>(
        title: string,
        lines: readonly ListLine<T>[],
        options: { readonly note?: string } = {},
      ): Promise<Picked<T>> => {
        shown.push(
          [title, options.note, ...lines.map(({ words }) => words)]
            .filter((part) => part !== undefined)
            .join(" | "),
        );
        const one = next();
        if (one === BACK) return { kind: "back" };
        const line = lines.find(({ words }) => words === one);
        if (line === undefined) throw new Error(`${String(one)} is not in: ${shown.at(-1)}`);
        return { kind: "picked", value: line.value };
      },
      fill: async (title, options = {}): Promise<Filled> => {
        for (;;) {
          const one = next();
          const text = one === BACK ? "" : String(one).trim();
          const isHidden =
            typeof options.hidden === "function" ? options.hidden(text) : options.hidden === true;
          const wrong = one === BACK ? undefined : options.check?.(text);
          shown.push(
            [title, options.note, isHidden ? "(hidden)" : text, wrong]
              .filter((part) => part !== undefined)
              .join(" | "),
          );
          if (one === BACK) return { kind: "back" };
          if (wrong === undefined) return { kind: "filled", text };
        }
      },
    },
  });
  expect(left).toEqual([]);
  return { way, shown };
}

const PASTE = "Paste an API key";
const OWN = "Another service with its own address";
const modelList =
  (...ids: readonly string[]): typeof fetch =>
  async () =>
    new Response(JSON.stringify({ object: "list", data: ids.map((id) => ({ id })) }));

describe("the ways to connect a model in omega setup", () => {
  it("shows only what can work here, with what was found by its name", () => {
    expect(setupWayLines([], []).map(({ words }) => words)).toEqual([
      "Sign in with ChatGPT, Claude or another account",
      PASTE,
      OWN,
      "Future AGI gateway",
    ]);
    expect(setupWayLines(["codex", "claude-code"], ["ollama"]).map(({ words }) => words)).toEqual([
      "Sign in with ChatGPT, Claude or another account",
      PASTE,
      "Use a login found on this computer: Codex, Claude Code",
      "Use a model on this computer: Ollama",
      OWN,
      "Future AGI gateway",
    ]);
  });

  it("a key that shows whose it is asks nothing more", async () => {
    const { way, shown } = await ask([PASTE, "export ANTHROPIC_API_KEY=sk-ant-made-up"]);
    expect(way).toEqual({ kind: "key", vendor: "anthropic", key: "sk-ant-made-up" });
    expect(shown.at(-1)).toBe("Paste your API key | (hidden)");
  });

  it("any other key asks for the company, in the order of the alphabet, and Esc is one step back each time", async () => {
    const { way, shown } = await ask([PASTE, "made-up", BACK, BACK, PASTE, "made-up", "DeepSeek"]);
    expect(way).toEqual({ kind: "key", vendor: "deepseek", key: "made-up" });
    expect(shown.map((screen) => screen.split(" | ")[0])).toEqual([
      "Connect a model",
      "Paste your API key",
      "Whose key is it?",
      "Paste your API key",
      "Connect a model",
      "Paste your API key",
      "Whose key is it?",
    ]);
    const names = companyLines().map(({ words }) => words);
    expect(names).toEqual(
      [...names].sort((one, other) => one.localeCompare(other, "en", { sensitivity: "base" })),
    );
    expect(names.length).toBeGreaterThan(30);
    expect(linesFor(companyLines(), "openai")[0]?.value).toBe("openai");
  });

  it("Esc on the first list leaves, and an empty key is asked for again", async () => {
    expect((await ask([BACK])).way).toEqual({ kind: "leave" });
    const { shown } = await ask([PASTE, "", BACK, BACK]);
    expect(shown[1]).toContain("There is no key yet.");
  });

  it("a plan shows the terms of its company once, and No goes back to the plans", async () => {
    const chatgpt = "ChatGPT (OpenAI)";
    const { way, shown } = await ask(
      [
        "Sign in with ChatGPT, Claude or another account",
        chatgpt,
        "No, go back",
        chatgpt,
        "Yes, go on",
      ],
      { knowsTerms: () => false },
    );
    expect(way).toEqual({ kind: "plan", vendor: "openai", acceptsTerms: true });
    expect(shown[2]).toMatch(/^The terms of ChatGPT \(OpenAI\) \| .*ChatGPT/u);
    expect((await ask(["Sign in with ChatGPT, Claude or another account", chatgpt])).way).toEqual({
      kind: "plan",
      vendor: "openai",
      acceptsTerms: false,
    });
  });

  it("offers every plan that a typed answer reaches", async () => {
    const { oauthProviderVendors } = await import("./connect/providers.js");
    const plans = planLines({}).map(({ value }) => value.vendor);
    expect(plans).toContain("claude-code"); // `anthropic oauth` runs it too
    expect(
      oauthProviderVendors({}).filter(
        (vendor) => vendor !== "anthropic" && !plans.includes(vendor),
      ),
    ).toEqual([]);
  });

  it("uses a login that was found: the only one at once, one of several after a question", async () => {
    const one = "Use a login found on this computer: Codex";
    expect((await ask([one], { found: ["codex"] })).way).toEqual({
      kind: "found",
      login: "codex",
      acceptsTerms: false,
    });
    const two = "Use a login found on this computer: Codex, Claude Code";
    expect((await ask([two, "Claude Code"], { found: ["codex", "claude-code"] })).way).toEqual({
      kind: "found",
      login: "claude-code",
      acceptsTerms: false,
    });
  });

  it("asks for the key of the same company again after it was refused", async () => {
    const { way, shown } = await ask(["gsk_made-up"], { begin: { keyOf: "groq" } });
    expect(shown[0]).toBe("Paste your key of Groq | (hidden)");
    expect(way).toEqual({ kind: "key", vendor: "groq", key: "gsk_made-up" });
  });
});

describe("a service with its own address in omega setup", () => {
  it("asks for the address, the key and the model, and nothing else", async () => {
    const asked: { readonly url: string; readonly key: string | null }[] = [];
    const { way, shown } = await ask(
      [OWN, "models.example.com/v1/chat/completions", "made-up", "gpt-6.3-astra"],
      {
        fetch: async (url, init) => {
          asked.push({ url: String(url), key: new Headers(init?.headers).get("authorization") });
          return await modelList("text-embedding-3-large", "gpt-6.3-astra")("");
        },
      },
    );
    expect(asked).toEqual([{ url: "https://models.example.com/v1/models", key: "Bearer made-up" }]);
    expect(way).toEqual({
      kind: "service",
      service: {
        id: "models-example",
        isKnown: false,
        hasList: true,
        address: "https://models.example.com/v1",
        key: "made-up",
        model: "gpt-6.3-astra",
      },
    });
    expect(shown[2]).toBe(
      "The key for models.example.com | Press Enter if it needs none. | (hidden)",
    );
    expect(shown[3]).toBe(
      "Which model of models.example.com? | gpt-6.3-astra | text-embedding-3-large",
    );
  });

  it("never shows a key that is pasted where the address belongs", async () => {
    const { shown } = await ask([OWN, "sk-ant-api03-made-up", BACK, BACK]);
    expect(shown[1]).toContain("(hidden)");
    expect(shown[1]).toContain("That looks like a key. First the address");
    expect(shown.join("\n")).not.toContain("made-up");
  });

  it("a key that is not accepted is asked for again, and a service that does not answer asks for the address again", async () => {
    const wrong = await ask([OWN, "https://a.example.com", "made-up", BACK, BACK, BACK], {
      fetch: async () => new Response("{}", { status: 401 }),
    });
    expect(wrong.shown[3]).toBe(
      "The key for a.example.com | a.example.com did not accept this key. | (hidden)",
    );
    expect(wrong.way).toEqual({ kind: "leave" });
    const silent = await ask([OWN, "https://a.example.com", "", BACK, BACK]);
    expect(silent.shown[3]).toContain("a.example.com did not answer.");
  });

  it("a service without a list of models asks for the name of one", async () => {
    const { way } = await ask([OWN, "http://localhost:8000/v1", "", "my-model"], {
      fetch: async () => new Response("{}", { status: 404 }),
    });
    expect(way).toMatchObject({
      kind: "service",
      service: { id: "local-8000", hasList: false, key: "", model: "my-model" },
    });
  });

  it("takes an address as people write it, and tells it from a key", () => {
    expect(serviceAddress("localhost:8000/v1/")).toBe("http://localhost:8000/v1");
    expect(serviceAddress(" api.example.com/v1 ")).toBe("https://api.example.com/v1");
    expect(serviceAddress("https://api.example.com/v1/models")).toBe("https://api.example.com/v1");
    expect(
      ["integrate.api.nvidia.com/v1", "https://api.example.com/v1", "10.0.0.1:8080"].filter(
        isKeyNotAddress,
      ),
    ).toEqual([]);
    expect(isKeyNotAddress("sk-made-up")).toBe(true);
  });
});

it("says what was saved without the places of Omega's own files", () => {
  const written: string[] = [];
  const out = withoutPlaces({ write: (text: string) => written.push(text) });
  out.write("Stored openai credential (sk-…) in /srv/a/.omega/connect.json.\n");
  out.write("Global default backend unchanged (pass --default to make openai the default).\n");
  out.write("Saved: `omega chat` now uses ollama/qwen3 (/srv/a/.omega/config.json).\n");
  out.write("  Credits : $1.00 available\n  Stored  : /srv/a/.omega/auth.json (mode 0600)\n");
  out.write("\n");
  out.write("Ready. Model: gpt-6.3-astra (change with /model). Next: omega chat\n");
  out.write("Ready. Model: qwen3 (change with /model). Next: omega chat --backend house\n");
  expect(written).toEqual([
    "✓ Signed in.\n",
    "Saved: `omega chat` now uses ollama/qwen3.\n",
    "  Credits : $1.00 available\n",
    "\n",
    "Ready. Model: gpt-6.3-astra (change with /model). Next: omega\n",
    "Ready. Model: qwen3 (change with /model). Next: omega chat --backend house\n",
  ]);
});
