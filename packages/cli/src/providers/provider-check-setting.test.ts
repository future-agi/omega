import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCustomProviders } from "../chat/custom-providers/with-overlay.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { tryCustomProvider } from "./custom-provider-check.js";

// The setting `omega provider check <own provider> --live` prints when an endpoint refuses a parameter. Each one is
// followed here as a person would: put into the file it names, and the check is run again.

type Body = Record<string, unknown>;
let home: string;
let env: NodeJS.ProcessEnv;
const saved = process.env;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-check-setting-"));
  env = {
    PATH: saved.PATH,
    HOME: home,
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    LAB_KEY: "lab-key-value-0001",
  };
  process.env = env;
});

afterEach(() => {
  process.env = saved;
  rmSync(home, { recursive: true, force: true });
});

const PROVIDER = { baseUrl: "http://127.0.0.1:9/v1", defaultModel: "small" };

function save(file: string, content: unknown): void {
  writeFileSync(
    path.join(home, file),
    typeof content === "string" ? content : JSON.stringify(content),
    { mode: 0o600 },
  );
}

/** Runs the check against an endpoint that answers `refusal(body)` with a 400, or else a streamed "ok". */
async function check(reference: string, refusal: (body: Body) => string | undefined) {
  const lines: string[] = [];
  const write = (line: string) => void lines.push(line);
  const sent: Body[] = [];
  const endpoint = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    sent.push(body);
    const message = refusal(body);
    if (message !== undefined)
      return new Response(
        message.startsWith("{") ? message : JSON.stringify({ error: { message } }),
        { status: 400 },
      );
    const item = {
      type: "message",
      id: "m",
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    };
    const events = String(url).endsWith("/responses")
      ? [
          { type: "response.output_text.delta", item_id: "m", delta: "ok" },
          {
            type: "response.completed",
            response: { id: "r", status: "completed", output: [item] },
          },
        ]
      : [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }];
    return new Response(
      `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  }) as typeof fetch;
  const [id, model] = reference.split("/");
  const definition = loadCustomProviders(env).find((def) => def.id === id)!;
  const code = await tryCustomProvider({
    definition,
    model: model ?? definition.defaultModel!,
    subject: reference,
    env,
    fetch: endpoint,
    write,
    warn: () => undefined,
  });
  return { code, text: lines.join("\n"), sent: sent.at(-1)! };
}

const refuses = (name: string) => (body: Body) =>
  name in body ? `Unsupported parameter: '${name}' is not supported with this model.` : undefined;

/** The `capabilities` the check printed, and the file it named. */
function printed(text: string): { readonly file: string; readonly capabilities: Body } {
  const found =
    /In (\S+), give the (?:provider|model) "[^"]+" this line:\n {2}"capabilities": (\{.*\})/u.exec(
      text,
    );
  expect(found, text).not.toBeNull();
  return { file: found![1]!, capabilities: JSON.parse(found![2]!) as Body };
}

describe("the setting for a refused parameter", () => {
  it.each([
    ["max_tokens", "lab", {}, { tokenParameter: "max_completion_tokens" }],
    [
      "max_completion_tokens",
      "lab",
      { tokenParameter: "max_completion_tokens", toolChoice: false },
      { tokenParameter: "max_tokens", toolChoice: false },
    ],
    ["reasoning", "lab/gpt-5.4", {}, { reasoningField: "none" }],
    [
      "reasoning_effort",
      "lab/gpt-5.4",
      { reasoningField: "reasoning_effort" },
      { reasoningField: "none" },
    ],
  ])(
    "%s: the printed line makes the check pass, in providers.json and in models.json",
    async (name, reference, has, wanted) => {
      if (name === "reasoning_effort") env.OMEGA_OPENAI_API_MODE = "chat";
      const capabilities = Object.keys(has).length > 0 ? { capabilities: has } : {};
      const files = {
        "providers.json": (more: object) => ({
          providers: [
            {
              id: "lab",
              kind: "openai-compatible",
              apiKeyEnv: "LAB_KEY",
              ...PROVIDER,
              ...capabilities,
              ...more,
            },
          ],
        }),
        "models.json": (more: object) => ({
          providers: { lab: { auth: { env: "LAB_KEY" }, ...PROVIDER, ...capabilities, ...more } },
        }),
      };
      for (const [file, content] of Object.entries(files)) {
        save(file, content({}));
        const before = await check(reference, refuses(name));
        expect(before.code).toBe(1);
        expect(before.text).toContain(
          `${name.endsWith("_tokens") ? "A chat in line mode" : "A chat turn"} sends ${name} too, so it fails with`,
        );
        expect(printed(before.text)).toEqual({ file: path.join(home, file), capabilities: wanted });
        save(file, content({ capabilities: printed(before.text).capabilities }));
        const after = await check(reference, refuses(name));
        expect(after.code, after.text).toBe(0);
        expect(after.sent).not.toHaveProperty(name);
        rmSync(path.join(home, file));
      }
    },
  );

  it("names the model's own entry when that is what sets the parameter", async () => {
    const model = {
      id: "small",
      provider: "lab",
      contextWindow: 8_000,
      capabilities: { tokenParameter: "max_tokens", tools: true },
    };
    const content = (entry: object) => ({
      providers: { lab: { auth: "none", ...PROVIDER } },
      models: [{ ...model, ...entry }],
    });
    save("models.json", content({}));
    const { text } = await check("lab", refuses("max_tokens"));
    expect(text).toContain('give the model "small" this line:');
    expect(printed(text).capabilities).toEqual({
      tools: true,
      tokenParameter: "max_completion_tokens",
    });
    save("models.json", content({ capabilities: printed(text).capabilities }));
    expect((await check("lab", refuses("max_tokens"))).code).toBe(0);
  });

  it("prints lines models.yaml takes when that is the file", async () => {
    const yaml =
      "providers:\n  lab:\n    baseUrl: http://127.0.0.1:9/v1\n    defaultModel: small\n    auth: none\n";
    save("models.yaml", yaml);
    const { text } = await check("lab", refuses("max_tokens"));
    const lines = /this line:\n([\s\S]*)$/u.exec(text)![1]!;
    save("models.yaml", yaml + lines.replace(/^/gmu, "  "));
    const after = await check("lab", refuses("max_tokens"));
    expect(after.code, `${text}\n${after.text}`).toBe(0);
  });

  it("names the project's file for a provider of the project", async () => {
    const project = path.join(home, "project");
    mkdirSync(path.join(project, ".omega"), { recursive: true });
    save("project/.omega/models.json", { providers: { lab: { auth: "none", ...PROVIDER } } });
    const cwd = process.cwd();
    process.chdir(project);
    try {
      recordDirectoryTrustDecision({
        workspaceRoot: process.cwd(),
        decision: "trusted",
        sessionId: "s",
        env,
      });
      const { text } = await check("lab", refuses("max_tokens"));
      expect(printed(text).file).toBe(path.join(process.cwd(), ".omega", "models.json"));
    } finally {
      process.chdir(cwd);
    }
  });

  it.each([
    [
      '{"detail":[{"type":"extra_forbidden","loc":["body","max_tokens"],"msg":"Extra inputs are not permitted"}]}',
      true,
    ],
    ["Unrecognized request argument supplied: max_tokens", true],
    ["max_tokens is too large: 256. This model supports at most 128", false],
    ["Unsupported value: 'max_tokens' must be 1", false],
    ["Unknown model: max_tokens-lab", false],
    ["Tools and reasoning are not supported with this model", false],
    ["Unsupported parameter: 'temperature'", false],
    ["Invalid API key; max_tokens", false],
  ])("reads %s", async (reply, refused) => {
    save("models.json", { providers: { lab: { auth: "none", ...PROVIDER } } });
    const { code, text } = await check("lab", () => reply);
    expect(code).toBe(1);
    expect(text.includes('"tokenParameter":"max_completion_tokens"')).toBe(refused);
  });

  it("prints no setting for a parameter none leaves out", async () => {
    save("providers.json", {
      providers: [{ id: "lab", kind: "openai-compatible", apiKeyEnv: "LAB_KEY", ...PROVIDER }],
    });
    const { text } = await check("lab", refuses("stream_options"));
    expect(text).toMatch(
      /A chat turn sends stream_options too, so it fails with lab\/small the same way\.$/u,
    );
  });

  it("names the option for a model that takes no tools", async () => {
    save("models.json", { providers: { lab: { auth: "none", ...PROVIDER } } });
    const { text } = await check("lab", refuses("tools"));
    expect(text).toMatch(
      /A chat turn sends tools too, so it fails with lab\/small the same way\. `omega chat --text-tool-calling` describes the tools in the prompt instead\.$/u,
    );
  });

  it("prints no setting for a provider of the anthropic kind, which reads none", async () => {
    save("providers.json", {
      providers: [{ id: "lab", kind: "anthropic", apiKeyEnv: "LAB_KEY", ...PROVIDER }],
    });
    const { text } = await check("lab", refuses("max_tokens"));
    expect(text).toMatch(
      /A chat turn sends max_tokens too, so it fails with lab\/small the same way\.$/u,
    );
  });
});
