import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameUnlistedModels, overlayCustomProviders } from "../connect/model-registry-providers.js";
import { isSetUp } from "./set-up.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { askUnlistedService, firstUnlistedService, unlistedService } from "./unlisted-service.js";

let home = "";
let workspace = "";
let env: NodeJS.ProcessEnv = {};
let count = 0;

const file = (): string => path.join(home, "models.json");
/** Each test has an address of its own: a model that was named for one is kept for the whole process. */
function saved(more: object = {}): string {
  const baseUrl = `http://127.0.0.1:9/${(count += 1)}/v1`;
  writeFileSync(
    file(),
    JSON.stringify({
      version: 1,
      providers: { own: { baseUrl, auth: { env: "OWN_KEY" }, ...more } },
    }),
  );
  return baseUrl;
}
const lists = (...ids: string[]) =>
  vi.fn(
    async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 }),
  );
const never = () =>
  vi.fn(
    (_url: unknown, init?: { signal?: AbortSignal | null }) =>
      new Promise<Response>((_done, fail) =>
        init?.signal?.addEventListener("abort", () => fail(new Error("stopped"))),
      ),
  );

const start = (
  args: readonly string[],
  fetch: unknown,
  options: Parameters<typeof resolveChatStartupRuntime>[2] = {},
) =>
  resolveChatStartupRuntime(
    args,
    { env, workspace, oneShot: true, fetch: fetch as typeof globalThis.fetch },
    options,
  );

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-unlisted-"));
  workspace = path.join(home, "work");
  mkdirSync(workspace);
  env = { HOME: home, OMEGA_HOME: home, OWN_KEY: "made-up-key-0001" };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("a chat on an address of one's own that was saved without a model", () => {
  it("runs on the model that is named, without asking for a list, and leaves the file as it is", async () => {
    saved();
    const before = readFileSync(file(), "utf8"),
      fetch = never();
    const started = await start(["--backend", "own", "--model", "stub-large"], fetch);
    expect(started.ok && [started.runtime.model, started.runtime.requestedBackend]).toEqual([
      "stub-large",
      "own",
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(file(), "utf8")).toBe(before);
    // Every other list of this run has it too, so that the rules for services are asked about it.
    expect(overlayCustomProviders(env).map(({ id, defaultModel }) => [id, defaultModel])).toEqual([
      ["own", "stub-large"],
    ]);
  });

  it("a script runs on the best model that the address names, and changes no file", async () => {
    const url = saved(),
      fetch = lists("text-embedding-3-large", "stub-large", "stub-small");
    const before = readFileSync(file(), "utf8");
    const started = await start(["--backend", "own"], fetch);
    expect(started.ok && started.runtime.model).toBe("stub-large");
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch.mock.calls[0]).toEqual([
      `${url}/models`,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer made-up-key-0001" }),
      }),
    ]);
    await new Promise((done) => setTimeout(done, 150));
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(readdirSync(home).filter((name) => name.startsWith("models."))).toEqual(["models.json"]);
    expect(overlayCustomProviders(env)[0]?.models).toEqual([
      "stub-large",
      "text-embedding-3-large",
      "stub-small",
    ]);
  });

  it("a chat that somebody sits at keeps the list, but not in a CI run", async () => {
    saved();
    env = { ...env, CI: "true" };
    const before = readFileSync(file(), "utf8");
    const inCi = await start(["--backend", "own"], lists("stub-large", "stub-small"), {
      asksForModel: true,
    });
    expect(inCi.ok && inCi.runtime.model).toBe("stub-large");
    await new Promise((done) => setTimeout(done, 150));
    expect(readFileSync(file(), "utf8")).toBe(before);
    delete env["CI"];
    saved();
    await start(["--backend", "own"], lists("text-embedding-3-large", "stub-large", "stub-small"), {
      asksForModel: true,
    });
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(file(), "utf8"))).toMatchObject({
        providers: { own: { defaultModel: "stub-large" } },
        models: [{}, {}, {}],
      }),
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "runs the same where nothing can be written",
    async () => {
      saved();
      chmodSync(home, 0o500);
      try {
        const started = await start(["--backend", "own"], lists("stub-large"), {
          asksForModel: true,
        });
        expect(started.ok && started.runtime.model).toBe("stub-large");
        await new Promise((done) => setTimeout(done, 300));
      } finally {
        chmodSync(home, 0o700);
      }
    },
  );

  it("is used by a chat that names nothing, but only where no key and no other service is there", async () => {
    saved();
    const plain = await start([], lists("stub-large"), { keylessScriptRefusal: true });
    expect(plain.ok && [plain.runtime.model, plain.runtime.storedChoiceLine]).toEqual([
      "stub-large",
      "Using own (stub-large), the endpoint you added.",
    ]);
    saved();
    env = { ...env, OPENAI_API_KEY: "sk-made-up" };
    const fetch = lists("stub-large");
    const withKey = await start([], fetch, { asksForModel: true });
    expect(withKey.ok && withKey.runtime.unlisted).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("opens without a model within seconds when the address never answers, and says which one waits", async () => {
    saved();
    const began = Date.now(),
      started = await start(["--backend", "own"], never(), { asksForModel: true });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(started.ok && [started.runtime.keylessFallback, started.runtime.unlisted]).toEqual([
      true,
      { id: "own", name: "own at 127.0.0.1:9", answer: "silent" },
    ]);
  });

  it("a run that nobody watches is refused, and told how to name the model", async () => {
    saved();
    const started = await start(
      ["--backend", "own"],
      vi.fn(async () => new Response("{}", { status: 404 })),
    );
    expect(!started.ok && [started.actionable.summary, started.actionable.fixes[0]?.text]).toEqual([
      expect.stringMatching(/^provider own is not in use: no models yet/u),
      "omega chat --backend own --model <name>   (a model that own has)",
    ]);
  });

  it("names the variable when the key is missing, and asks nobody", async () => {
    saved();
    delete env["OWN_KEY"];
    const fetch = never(),
      started = await start(["--backend", "own"], fetch, { asksForModel: true });
    expect(!started.ok && started.actionable.summary).toContain("set OWN_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("counts as set up, and one with a model or the name of a known company is none of these", async () => {
    saved();
    expect(await isSetUp({ args: [], env })).toBe(true);
    expect(await isSetUp({ args: [], env: { ...env, OPENAI_API_KEY: "sk-made-up" } })).toBe(false);
    saved({ defaultModel: "stub-large" });
    expect(unlistedService("own", env)).toBeUndefined();
    writeFileSync(
      file(),
      JSON.stringify({
        version: 1,
        providers: { openai: { baseUrl: "http://127.0.0.1:9/v1", auth: { none: true } } },
      }),
    );
    expect(firstUnlistedService(env)).toBeUndefined();
  });
});

describe("what an address says when it is asked again", () => {
  const answers = [
    { said: "no-list", fetch: () => vi.fn(async () => new Response("{}", { status: 404 })) },
    { said: "no-list", fetch: () => lists() },
    { said: "key", fetch: () => vi.fn(async () => new Response("{}", { status: 401 })) },
    { said: "silent", fetch: () => vi.fn(async () => Promise.reject(new Error("refused"))) },
    { said: "models", fetch: () => lists("stub-large") },
  ];
  it.each(answers)("$said", async ({ said, fetch }) => {
    saved();
    expect(
      await askUnlistedService("own", {
        env,
        cwd: workspace,
        fetch: fetch() as unknown as typeof globalThis.fetch,
      }),
    ).toBe(said);
  });

  it("a project's own file is not written to", async () => {
    saved();
    nameUnlistedModels("nobody", ["stub-large"], env);
    expect(unlistedService("own", env)).toBeDefined();
  });
});
