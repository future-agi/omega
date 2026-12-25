import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAgentServer } from "@omega/agent-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInGuardNodeOption } from "../../../scripts/lib/no-sign-in-guard.mjs";
import {
  managedRefusalAdvice,
  setManagedSettingsSystemPathForTests,
} from "./chat/managed-settings.js";
import { chatProviderCatalogEntryForBackend } from "./chat/provider-catalog-data.js";
import { MODELS_DEV_VENDOR_MAP } from "./connect/models-dev.js";
import { parseStudioDevArgs, startStudioDev } from "./dev/dev-command.js";
import { modelRefusal, servedModelRefusal } from "./model-policy.js";
import { serveCommand } from "./serve-command.js";

// The managed model rules on the commands that serve a project, over real HTTP and a real worker process: the policy
// is read again for each run, so it also holds on a server that started before the rule was written.

/** A stub of OpenAI's streamed Responses API; it records each model a request names. */
const requested: string[] = [];
const stub = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += String(chunk);
  });
  request.on("end", () => {
    const { model } = JSON.parse(body || "{}") as { model?: string };
    requested.push(model ?? "?");
    if (model === "gpt-down") {
      response.writeHead(503).end("{}");
      return;
    }
    const content = [{ type: "output_text", text: "ok", annotations: [] }];
    const answer = {
      id: "x",
      object: "response",
      status: "completed",
      model,
      output: [{ type: "message", id: "m", role: "assistant", status: "completed", content }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
    response.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
    const events = [
      { type: "response.output_text.delta", item_id: "m", delta: "ok" },
      { type: "response.completed", response: answer },
    ];
    response.end(
      stream
        ? events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
        : JSON.stringify(answer),
    );
  });
});

// The CLI's test setup preloads its sign-in guard through NODE_OPTIONS, and a worker refuses any preload.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  const rest = guardedNodeOptions?.replace(signInGuardNodeOption(), "").trim();
  if (rest === undefined || rest === "") delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = rest;
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const TOKEN = "synthetic-serve-token-for-model-policy-0000";
const DENY = { models: { denylist: ["gpt-blocked"] } };
const ALLOW = { models: { allowlist: ["openai:gpt-open"] } };
const denied = `Model "openai:gpt-blocked" is blocked by managed policy (models.denylist).`;
const notAllowed = `Model "openai:gpt-blocked" is not permitted by managed policy (allowed models: openai:gpt-open).`;
const unreadable = `Model "openai:gpt-blocked" is blocked because managed settings failed closed.`;

let root = "";
const previousCwd = process.cwd();
const closing: (() => Promise<unknown>)[] = [];
/** What the server under test printed. */
const lines: string[] = [];
const policy = (value: unknown): void => {
  const file = path.join(root, "managed-settings.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  setManagedSettingsSystemPathForTests(file);
};
const noPolicy = (): void => setManagedSettingsSystemPathForTests(path.join(root, "absent.json"));

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    stub.listen(0, "127.0.0.1", resolve);
  });
});
afterAll(async () => {
  await new Promise((resolve) => {
    stub.close(resolve);
  });
});
beforeEach(() => {
  requested.length = 0;
  lines.length = 0;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-model-policy-servers-")));
  mkdirSync(path.join(root, "home"), { mode: 0o700 });
  const env = {
    OMEGA_HOME: path.join(root, "home"),
    OPENAI_API_KEY: "stub",
    OPENAI_BASE_URL: `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}/v1`,
    OMEGA_MODEL_RETRY: "off",
    OMEGA_TELEMETRY: "0",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  noPolicy();
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  process.chdir(previousCwd);
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** What `omega init` writes for one agent: a JSON spec, no code. */
function project(): string {
  const folder = path.join(root, "project");
  mkdirSync(folder);
  const spec = {
    id: "agent",
    name: "agent",
    instructions: "be short",
    model: "openai:gpt-blocked",
  };
  writeFileSync(path.join(folder, "omega.agent.json"), JSON.stringify(spec));
  return folder;
}

/** Adds two entries whose app lists a router and a fallback list. `openai:gpt-down` always fails at the stub. */
function wrappersProject(): string {
  const folder = project();
  mkdirSync(path.join(folder, "node_modules", "@omega"), { recursive: true });
  const core = fileURLToPath(new URL("../../core", import.meta.url));
  symlinkSync(core, path.join(folder, "node_modules", "@omega", "core"));
  const entry = (id: string, model: string, provider: string) => {
    const nodes = [
      { id: "in", kind: "input" },
      { id: "ag", kind: "agent", config: { agentId: "a" } },
    ];
    const edges = [{ id: "e", source: "in", target: "ag" }];
    const code = `import { createOmega, createProviderFromModel, modelRouter, withModelFallbacks } from "@omega/core";
const [down, blocked] = ["openai:gpt-down", "openai:gpt-blocked"].map((id) => createProviderFromModel(id));
const agents = [{ id: "a", name: "a", instructions: "x", model: "${model}", tools: [] }];
export const app = (studio) => createOmega({ ...studio, providers: [${provider}], agents });
export const workflow = ${JSON.stringify({ id, name: id, nodes, edges })};
`;
    writeFileSync(path.join(folder, `${id}.mjs`), code);
    return { id, kind: "workflow", module: `./${id}.mjs`, export: "workflow" };
  };
  const entries = [
    entry("router", "desk-router", `modelRouter({ id: "desk-router", providers: [blocked] })`),
    entry("fallbacks", "openai:gpt-down", "withModelFallbacks(down, [blocked])"),
  ];
  writeFileSync(path.join(folder, "omega.studio.json"), JSON.stringify({ entries }));
  return folder;
}
interface Served {
  readonly url: string;
  readonly token: string;
}

/** `omega serve` as a command starts it, stopped by its own signal. */
async function serve(folder = project()): Promise<Served> {
  const port = await new Promise<number>((resolve) => {
    const probe = http.createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo;
      probe.close(() => resolve(free));
    });
  });
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  const stop = new AbortController();
  const print = (line: string) => lines.push(line);
  const running = serveCommand(
    ["--project", folder, "--port", String(port), "--token-file", tokenFile, "--grace-ms", "0"],
    { print, printError: print, stop: stop.signal },
  );
  closing.push(() => {
    stop.abort();
    return running;
  });
  const url = `http://127.0.0.1:${String(port)}`;
  await vi.waitFor(
    async () => {
      expect((await fetch(`${url}/health`)).status, lines.join("\n")).toBe(200);
    },
    { timeout: 60_000, interval: 100 },
  );
  return { url, token: TOKEN };
}

/** `omega dev`, which is also `omega studio`. */
async function dev(folder = project()): Promise<Served> {
  const handle = await startStudioDev(
    parseStudioDevArgs(["--project", folder, "--port", "0"], folder),
    { print: (line) => lines.push(line) },
  );
  closing.push(() => handle.close());
  return { url: handle.server.url, token: handle.key.key };
}

/** One API call: its answer as text, and the run or error it holds. */
async function api(
  { url, token }: Served,
  route: string,
  body?: unknown,
): Promise<{ readonly text: string; readonly json: { id: string; status: string } }> {
  const response = await fetch(`${url}/studio/v1/runs${route}`, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { text, json: JSON.parse(text) as { id: string; status: string } };
}
const RUN = { entry: "agent", input: { message: "hi" } };

const SERVERS: [string, (folder?: string) => Promise<Served>][] = [
  ["omega serve", serve],
  ["omega dev and omega studio", dev],
];
describe("a server whose project names a model the managed policy refuses", () => {
  it.each(SERVERS)(
    "%s refuses a router and a fallback list for a model in it",
    async (_name, start) => {
      const served = await start(wrappersProject());
      const run = async (entry: string) => {
        const { text, json } = await api(served, "", { entry, input: { message: "hi" } });
        const words = /Model \\"[^"]*\\" is [^"]*/u.exec(text)?.[0].replaceAll("\\", "");
        return [json.status, words, requested.splice(0)];
      };
      const allow = ["desk-router", "openai:gpt-down"];
      const notPermitted = `Model "openai:gpt-blocked" is not permitted by managed policy (allowed models: ${allow.join(", ")}).`;
      for (const [rules, words] of [
        [undefined, undefined],
        [DENY, denied],
        [{ models: { allowlist: allow } }, notPermitted],
        [{ models: { allowlist: [...allow, "openai:gpt-blocked"] } }, undefined],
      ] as const) {
        if (rules !== undefined) policy(rules);
        const status = words === undefined ? "succeeded" : "failed";
        const sent = words === undefined ? ["gpt-blocked"] : [];
        expect(await run("router")).toEqual([status, words, sent]);
        const both = words === undefined ? ["gpt-down", ...sent] : [];
        expect(await run("fallbacks")).toEqual([status, words, both]);
      }
      policy("{ not json");
      for (const entry of ["router", "fallbacks"])
        expect(await run(entry)).toEqual(["failed", expect.any(String), []]);
    },
    120_000,
  );
  it.each(SERVERS)(
    "%s fails each run and each try with the policy's words and sends nothing, also when the rule is newer than the server",
    async (_name, start) => {
      const served = await start();
      const before = await api(served, "", RUN);
      expect(before.json.status, before.text).toBe("succeeded");
      expect(requested.splice(0)).toEqual(["gpt-blocked"]);
      const callId = /"callId":"([^"]+)"/u.exec(
        (await api(served, `/${before.json.id}/trace-tree`)).text,
      )?.[1];
      for (const [rules, words] of [
        [DENY, denied],
        [ALLOW, notAllowed],
        ["{ not json", unreadable],
      ] as const) {
        policy(rules);
        // "Try this call" sends one recorded call again, without a run. First, so that no run has asked the policy yet.
        const tried = await api(served, `/${before.json.id}/calls/${String(callId)}/try`, {});
        expect(tried.json).toMatchObject({
          error: { code: "model_unavailable", message: words },
        });
        const refused = await api(served, "", RUN);
        expect(refused.json.status, words).toBe("failed");
        expect(refused.text).toContain(JSON.stringify(words).slice(1, -1));
        // Which file cannot be read, and what is in it, is for the server's own log.
        for (const { text } of [tried, refused])
          expect(text).not.toMatch(/managed-settings|not json/u);
      }
      expect(requested).toEqual([]);
      noPolicy();
      expect((await api(served, "", RUN)).json.status).toBe("succeeded");
      expect(requested).toEqual(["gpt-blocked"]);
    },
    120_000,
  );
  it.each(SERVERS)(
    "%s names the refused model when it starts, and says nothing without a rule for it",
    async (name, start) => {
      const said = () =>
        lines.filter((line) => line.endsWith(" Runs that use it fail and send nothing."));
      const prefix = name === "omega serve" ? "omega serve: " : "";
      project();
      for (const [rules, words] of [
        [DENY, denied],
        [ALLOW, notAllowed],
        ["{ not json", unreadable],
      ] as const) {
        policy(rules);
        await start(path.join(root, "project"));
        await vi.waitFor(() => expect(said()).not.toEqual([]), { timeout: 20_000 });
        expect(new Set(said())).toEqual(
          new Set([`${prefix}${words} Runs that use it fail and send nothing.`]),
        );
        for (const close of closing.splice(0)) await close();
        lines.length = 0;
      }
      policy({ models: { denylist: ["gpt-other"] } });
      const served = await start(path.join(root, "project"));
      expect((await api(served, "", RUN)).json.status).toBe("succeeded");
      expect(said()).toEqual([]);
    },
    180_000,
  );
});

it.each([
  ["has no check: @omega/agent-server has no policy of its own", undefined],
  [
    "has one whose policy is not in force",
    Object.assign(() => "refused", { inForce: () => false }),
  ],
])(
  "a server runs every model when it %s",
  async (_name, modelRefusal) => {
    policy(DENY);
    const server = await startAgentServer({
      projectPath: project(),
      port: 0,
      token: TOKEN,
      storePath: path.join(root, "runs.sqlite"),
      ...(modelRefusal === undefined ? {} : { modelRefusal }),
    });
    closing.push(() => server.close());
    const run = await api({ url: server.url, token: TOKEN }, "", RUN);
    expect(run.json.status, run.text).toBe("succeeded");
    expect(requested).toEqual(["gpt-blocked"]);
  },
  120_000,
);

describe("the check a server is given", () => {
  it("tells the caller only that the settings refuse the model, and its own log why, once until they change", () => {
    const log: string[] = [];
    const refusal = servedModelRefusal({}, (line) => log.push(line));
    const served = { id: "openai:gpt-blocked" };
    policy("{ not json");
    expect([refusal(served), refusal(served)]).toEqual([unreadable, unreadable]);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("Every model of this server is blocked because managed settings");
    expect(log[0]).toContain(root);
    policy(DENY);
    expect(refusal(served)).toBe(denied);
    expect(log).toHaveLength(1);
    policy("{ not json");
    expect(refusal(served)).toBe(unreadable);
    expect(log).toHaveLength(2);
  });

  const refuses = (
    models: { readonly allowlist?: string[]; readonly denylist?: string[] },
    served: Parameters<ReturnType<typeof servedModelRefusal>>[0],
  ): boolean => {
    policy({ models });
    return servedModelRefusal({})(served) !== undefined;
  };

  it("judges a model by its id, by what its provider requests and by the vendor either names", () => {
    expect(
      refuses({ denylist: ["openai:gpt-5"] }, { id: "openai:gpt-5", requestModel: "gpt-5" }),
    ).toBe(true);
    expect(refuses({ denylist: ["openai:*"] }, { id: "openai:gpt-5" })).toBe(true);
    expect(refuses({ allowlist: ["openai:*"] }, { id: "openai:gpt-5" })).toBe(false);
    expect(refuses({ denylist: ["gpt-5"] }, { id: "house", requestModel: "gpt-5" })).toBe(true);
    const alias = { id: "openai:gpt-5", requestModel: "gpt-5-snapshot" };
    expect(refuses({ denylist: ["openai:gpt-5"] }, alias)).toBe(true);
    expect(refuses({ denylist: ["gpt-5-snapshot"] }, alias)).toBe(true);
    expect(refuses({ allowlist: ["gpt-5*"] }, alias)).toBe(false);
    expect(refuses({ allowlist: ["gpt-5"] }, { id: "house", requestModel: "gpt-5" })).toBe(false);
    const route = { providerId: "openai", modelId: "gpt-5", endpointId: "e" };
    expect(refuses({ denylist: ["openai:gpt-5"] }, { id: "house", route })).toBe(true);
    expect(refuses({ allowlist: ["house"] }, { id: "house" })).toBe(false);
  });

  it("judges the model a provider requests also when the provider's id ends in its name", () => {
    for (const id of ["acme:eu-gpt-5", "acme:azure/gpt-5", "acme:gpt-5", "echo:gpt-5", "echo"])
      expect(refuses({ denylist: ["gpt-5"] }, { id, requestModel: "gpt-5" }), id).toBe(true);
    const route = { providerId: "openai", modelId: "gpt-5", endpointId: "e" };
    expect(refuses({ denylist: ["openai:*"] }, { id: "acme:gpt-5", route })).toBe(true);
    expect(refuses({ allowlist: ["acme:*"] }, { id: "acme:gpt-5", requestModel: "gpt-5" })).toBe(
      false,
    );
  });

  it("says whether there is a policy: a file that cannot be read is one", () => {
    const { inForce } = servedModelRefusal({});
    expect(inForce()).toBe(false);
    policy({ tools: { deny: ["shell"] } });
    expect(inForce()).toBe(false);
    policy(DENY);
    expect(inForce()).toBe(true);
    policy("{ not json");
    expect(inForce()).toBe(true);
  });

  it("holds the sign-in rules too, also when there is no rule about models", () => {
    policy({ auth: { allowedProviders: ["anthropic"] } });
    const refusal = servedModelRefusal({});
    expect(refusal.inForce()).toBe(true);
    expect(refusal({ id: "openai:gpt-5" })).toContain('Provider "openai" is not permitted');
    expect(refusal({ id: "anthropic:claude-opus-5-6" })).toBeUndefined();
  });

  it("calls the endpoint `omega acp` takes from OMEGA_MODEL_BASE_URL the gateway", () => {
    const served = { id: "omega-acp:corp-blocked", requestModel: "corp-blocked" };
    expect(refuses({ denylist: ["gateway:*"] }, served)).toBe(true);
    expect(refuses({ allowlist: ["gateway:corp-blocked"] }, served)).toBe(false);
  });

  it("judges a project's own `echo:x` by its id when it names no model", () => {
    expect(refuses({ denylist: ["echo:x"] }, { id: "echo:x" })).toBe(true);
  });
  it("leaves the echo model alone: it sends nothing", () => {
    policy("{ not json");
    expect(servedModelRefusal({})({ id: "echo" })).toBeUndefined();
  });
});

describe("the names a rule can use", () => {
  const refuses = (rule: string, model: string, provider?: string): readonly [boolean, boolean] => {
    policy({ models: { denylist: [rule] } });
    const deniedByIt = modelRefusal({}, model, provider) !== undefined;
    policy({ models: { allowlist: [rule] } });
    return [deniedByIt, modelRefusal({}, model, provider) === undefined];
  };

  it.each([
    ["moonshot", ["moonshotai", "moonshotai-cn"]],
    ["zai", ["zhipuai", "zhipuai-coding-plan", "zai-coding-plan"]],
  ])(
    "denies %s by its other names too, and permits each of them by its own name only",
    (name, others) => {
      for (const other of others) {
        expect(refuses(`${name}:*`, "some-model", other), other).toEqual([true, false]);
        expect(refuses(`${other}:*`, "some-model", name), other).toEqual([true, false]);
        expect(refuses(`${name}/some-model`, `${other}:some-model`), other).toEqual([true, false]);
        expect(refuses(`${other}:*`, "some-model", other), other).toEqual([true, true]);
        expect(refuses("some-*", "some-model", other), other).toEqual([true, true]);
        expect(refuses(`${name}:*`, `${name}:some-model`, other), other).toEqual([true, true]);
      }
      expect(refuses(`${name}:*`, "some-model", "openai")).toEqual([false, false]);
      // A rule that matches the id as it is written holds whatever the provider, as before.
      for (const id of ["moonshot:moonshotai/kimi-k2", "moonshotai-cn:moonshotai/kimi-k2"])
        expect(refuses("moonshotai/kimi-k2", id), id).toEqual([true, true]);
    },
  );

  it("knows every provider of the CLI by its models.dev name too", () => {
    for (const [vendor, name] of Object.entries(MODELS_DEV_VENDOR_MAP))
      expect(refuses(`${vendor}:*`, "some-model", name), `${vendor} is ${name}`).toEqual([
        true,
        // One that the CLI does not list as another name of the vendor goes by its own id on an allowlist.
        chatProviderCatalogEntryForBackend(name)?.backend === vendor,
      ]);
  });

  it("denies Google's models on Vertex too, with or without a region", () => {
    for (const model of [
      "gemini-3.5-flash",
      "gemini-3.5-flash@global",
      "google/gemini-3.5-flash",
      "gemini-3.5-flash@us-central1",
      "gemini-3.5-flash@Global",
      "gemini-3.5-flash@US-CENTRAL1",
      "gemini-3.5-flash@us-central1-a",
      "gemini-3.5-flash@ global",
    ]) {
      for (const rule of [
        "gemini-3.5-flash",
        "google:*",
        "gemini:*",
        "google/gemini-3.5-flash",
        "vertex:gemini-3.5-flash",
        "vertex:*",
      ]) {
        // An allowlist permits them there by the model's id or by the name of Vertex.
        const permits = !/^(?:google|gemini)[:/]/u.test(rule) || rule === model;
        expect(refuses(rule, model, "vertex"), `${rule} on ${model}`).toEqual([true, permits]);
        expect(refuses(rule, `vertex:${model}`), `${rule} on vertex:${model}`).toEqual([
          true,
          permits,
        ]);
      }
    }
    expect(refuses("google:*", "claude-opus-5-5@global", "vertex")).toEqual([false, false]);
    expect(refuses("google:*", "meta/llama-4", "vertex")).toEqual([false, false]);
    expect(refuses("google:*", "zai-org/glm-5-maas", "vertex-maas")).toEqual([false, false]);
    expect(refuses("zai-org/glm-5-maas", "vertex-maas:zai-org/glm-5-maas@global")).toEqual([
      true,
      true,
    ]);
    expect(refuses("vertex:*", "gemini-3.5-flash", "google")).toEqual([false, false]);
  });
  it("reads a very long Vertex id in a moment", () => {
    expect(refuses("gpt-5", `vertex:gemini${" ".repeat(100_000)}x`)).toEqual([false, false]);
  });
});

it("advises /model for a refused model only", () => {
  expect(managedRefusalAdvice(denied)).toContain("/model");
  expect(managedRefusalAdvice(notAllowed)).toContain("/model");
  const tool = managedRefusalAdvice(`Tool "shell" is denied by managed policy rule "shell".`);
  expect(tool).toBe("Ask your administrator if you need it.");
});
