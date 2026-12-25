import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { ReusableLoginVendor } from "../reusable-login.js";
import type { ChatTuiController, TuiEventHandlers, TuiModelOption, TuiModelSwitchResult, TuiStatus } from "./types.js";

/**
 * TUI-B06 "the model you pick binds" (plan X09, X10, X14; audit FR-03, PWR-19, FR-02, FR-05), driven through the
 * real App with a scripted controller. Runs s42-pick-together-80 and p21-model-80x24: picking a provider with no
 * key answered "Model switch couldn't complete. [TUI-PROVIDER-001] Together AI is not configured; log in before
 * switching to it." with no way to give it a key. Run s47-envkey-ask-80: Esc on setup with OPENAI_API_KEY set
 * said "OpenAI is ready." while nothing was bound.
 */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const NO_SAVED_LOGIN = (): readonly ReusableLoginVendor[] => [];
const TOGETHER_MODEL = "meta-llama/Llama-3.3-70B-Instruct-Turbo";
// Not secret-shaped: a test value, built from parts.
const TEST_KEY = ["tg", "test", "0000", "key"].join("");

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
  keylessFallback: true,
};

const OPTIONS: readonly TuiModelOption[] = [
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: false, via: "none" },
  { vendor: "together", label: "Together AI", defaultModel: TOGETHER_MODEL, configured: false, via: "none" },
  { vendor: "ollama", label: "Ollama (local)", defaultModel: "llama3.3", configured: false, via: "local" },
];

/** A frame as one line: colour codes removed and wrapped lines joined, so a sentence is matched across a wrap. */
const flat = (frame: string | undefined): string => (frame ?? "").replace(/\x1b\[[0-9;]*m/g, "").replace(/[│\s]+/g, " ");
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const pause = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function authTestEnv(): { readonly env: NodeJS.ProcessEnv; readonly root: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-auth-live-switch-"));
  const env = { OMEGA_HOME: path.join(root, "omega-home") } as NodeJS.ProcessEnv;
  mkdirSync(env.OMEGA_HOME!, { recursive: true });
  const credential = (provider: string, label: string) => ({
    provider,
    label,
    authMethod: "api_key",
    accessToken: `test-token-${provider}`,
    connectedAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z"
  });
  writeFileSync(path.join(env.OMEGA_HOME!, "auth.json"), JSON.stringify({
    schemaVersion: 2,
    activeProvider: "future-agi",
    providers: {
      "future-agi": credential("future-agi", "Future AGI Gateway"),
      openai: credential("openai", "OpenAI")
    }
  }));
  return { env, root };
}

/** A scripted controller: a key saved for a vendor makes its switch succeed; every call is recorded. */
function scriptedController(options: readonly TuiModelOption[] = OPTIONS): ChatTuiController & {
  readonly switchModel: ReturnType<typeof vi.fn>;
  readonly loginApiKey: ReturnType<typeof vi.fn>;
  readonly refreshModelOptions: ReturnType<typeof vi.fn>;
  readonly completeOnboarding: ReturnType<typeof vi.fn>;
} {
  let handlers: TuiEventHandlers | undefined;
  const keyed = new Set<string>();
  const current = (): readonly TuiModelOption[] =>
    options.map((o) => (keyed.has(o.vendor) ? { ...o, configured: true, via: "connect" as const } : o));
  const switchModel = vi.fn(async (vendor: string, modelId?: string): Promise<TuiModelSwitchResult> => {
    const option = current().find((o) => o.vendor === vendor);
    if (option === undefined || (!option.configured && option.via !== "local")) {
      return { ok: false, reason: `${option?.label ?? vendor} is not configured; log in before switching to it.` };
    }
    const model = modelId ?? option.defaultModel;
    handlers?.onStatus({ model, providerId: model, vendor, keylessFallback: false, statusLabel: "model switched" });
    return { ok: true, vendor, model, providerId: model, liveRebound: true };
  });
  const loginApiKey = vi.fn(async (vendor: string, _key: string) => {
    keyed.add(vendor);
    handlers?.onModelOptions(current());
    return { ok: true, vendor };
  });
  const completeOnboarding = vi.fn((vendor: string) => {
    const option = current().find((o) => o.vendor === vendor);
    if (option === undefined || !option.configured) return { ok: false as const, reason: "not configured" };
    handlers?.onStatus({ model: option.defaultModel, vendor, keylessFallback: false, statusLabel: "setup complete" });
    return { ok: true as const, backend: vendor, model: option.defaultModel, completedAt: "2026-10-24T00:00:00.000Z" };
  });
  return {
    start(h) {
      handlers = h;
      h.onModelOptions(current());
      h.onStatus({ statusLabel: "ready", busy: false, keylessFallback: true });
    },
    stop() { handlers = undefined; },
    submit: vi.fn(),
    interrupt() {},
    resolveApproval() {},
    switchModel,
    loginApiKey,
    completeOnboarding,
    refreshModelOptions: vi.fn(),
  };
}

/** Type a slash line, dismiss the slash menu it opens, then submit it (Enter after the ⌥⏎ window). */
async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settle();
  await pause();
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/\bsend\b/i));
  await settle();
  await pause(COMPOSER_ALT_ENTER_MS + 10);
  stdin.write("\r");
}

describe("a /model id alone goes back to the provider the chat came from", () => {
  const BOTH: readonly TuiModelOption[] = [
    { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
    { vendor: "openai-chatgpt", label: "ChatGPT", defaultModel: "gpt-5.5", configured: true, via: "connect" },
    { vendor: "google", label: "Google", defaultModel: "gemini-3-pro", configured: true, via: "env" },
  ];
  const onKey: TuiStatus = { ...STATUS, model: "gpt-5.5", vendor: "openai", keylessFallback: false };

  /** The provider `/model gpt-5.5` binds after the chat went from the OpenAI key to Google; `inTurn` is what Omega did itself before. */
  async function wayBack(inTurn: readonly Partial<TuiStatus>[] = []): Promise<unknown> {
    const base = scriptedController(BOTH);
    let handlers: TuiEventHandlers | undefined;
    const controller = { ...base, start: (next: TuiEventHandlers) => { handlers = next; next.onModelOptions(BOTH); next.onStatus(onKey); } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={onKey} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    for (const status of inTurn) { handlers!.onStatus(status); await settle(); await pause(); }
    base.start(handlers!); // its switches report to the same screen
    handlers!.onStatus({ model: "gemini-3-pro", vendor: "google", busy: false, autoModel: false, keylessFallback: false });
    await settle();
    await pause();
    await submitSlashLine(stdin, lastFrame, "/model gpt-5.5");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalled());
    return controller.switchModel.mock.calls[0]![0];
  }

  it("a chat on the OpenAI key does not come back on the ChatGPT account", async () => {
    expect(await wayBack()).toBe("openai");
  });

  it("a resumed chat, now on Google, is not moved to the ChatGPT account", async () => {
    const google: TuiStatus = { ...STATUS, model: "gemini-3-pro", vendor: "google", keylessFallback: false };
    const base = scriptedController(BOTH);
    const controller = { ...base, start: (next: TuiEventHandlers) => { next.onModelOptions(BOTH); next.onStatus(google); } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={google} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model gpt-5.5");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalled());
    expect(controller.switchModel.mock.calls[0]![0]).toBe("openai");
  });

  it("a /model typed while Omega still starts keeps the provider the chat was started on", async () => {
    const back = async (backend: string, rows = BOTH, model = "gpt-5.5"): Promise<unknown> => {
      const starting: TuiStatus = { ...STATUS, model, providerId: backend, keylessFallback: false };
      const base = scriptedController(rows);
      let handlers: TuiEventHandlers | undefined;
      const controller = { ...base, start: (next: TuiEventHandlers) => { base.start(next); handlers = next; next.onModelOptions(rows); } };
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={starting} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(handlers).toBeDefined());
      await settle();
      await submitSlashLine(stdin, lastFrame, "/model google gemini-3-pro");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledTimes(1));
      handlers!.onStatus({ busy: false, model: "gemini-3-pro", vendor: "google" });
      await settle();
      await pause();
      await submitSlashLine(stdin, lastFrame, `/model ${model}`);
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledTimes(2));
      return controller.switchModel.mock.calls[1]![0];
    };
    expect(await back("openai")).toBe("openai");
    expect(await back("chatgpt-subscription")).toBe("openai-chatgpt");
    expect(await back("openai-chatgpt")).toBe("openai-chatgpt");
    // A provider that could not start without a key is not a way back.
    expect(await back("openai", BOTH.map((row) => ({ ...row, configured: row.vendor !== "openai" })))).toBe("openai-chatgpt");
    // Claude Code signs in by itself and is no configured provider: it is a way back all the same.
    const claude = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5-5", configured: true, via: "env" },
      { vendor: "claude-code", label: "Claude Code", defaultModel: "claude-opus-5-5", configured: false, via: "local", credential: "local-cli" },
    ] as const satisfies readonly TuiModelOption[];
    expect(await back("claude-code", [...BOTH, ...claude], "claude-opus-5-5")).toBe("claude-code");
  });

  it("the provider a status named counts, not the one the launch asked for", async () => {
    const account: TuiStatus = { ...STATUS, providerId: "openai", model: "gpt-5.5", vendor: "openai-chatgpt", keylessFallback: false };
    const controller = scriptedController(BOTH);
    let handlers: TuiEventHandlers | undefined;
    const start = controller.start.bind(controller);
    controller.start = (next: TuiEventHandlers) => { start(next); handlers = next; next.onModelOptions(BOTH); next.onStatus(account); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={account} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onStatus({ busy: false, model: "gemini-3-pro", vendor: "google" });
    await settle();
    await pause();
    await submitSlashLine(stdin, lastFrame, "/model gpt-5.5");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalled());
    expect(controller.switchModel.mock.calls[0]![0]).toBe("openai-chatgpt");
  });

  it("a status that names no provider for a model that answers is no way back to the offline echo", async () => {
    const GROQ: readonly TuiModelOption[] = [
      ...BOTH,
      { vendor: "groq", label: "Groq", defaultModel: "openai/gpt-oss-120b", configured: true, via: "env" },
      { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" },
    ];
    const unnamed: TuiStatus = { ...STATUS, model: "groq/openai/gpt-oss-120b", vendor: "echo", keylessFallback: false };
    const base = scriptedController(GROQ);
    let handlers: TuiEventHandlers | undefined;
    const controller = { ...base, start: (next: TuiEventHandlers) => { handlers = next; base.start(next); next.onModelOptions(GROQ); next.onStatus(unnamed); } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={unnamed} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    handlers!.onStatus({ model: "gemini-3-pro", vendor: "google", busy: false });
    await settle();
    await pause();
    await submitSlashLine(stdin, lastFrame, "/model groq/openai/gpt-oss-120b");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalled());
    expect(controller.switchModel.mock.calls[0]!.slice(0, 2)).toEqual(["groq", "openai/gpt-oss-120b"]);
  });

  it("a provider Omega picked itself, in a turn or with /model auto, is not where the person put the chat", async () => {
    const account = { model: "gpt-5.5", vendor: "openai-chatgpt" };
    expect(await wayBack([{ ...account, busy: true }])).toBe("openai");
    expect(await wayBack([{ ...account, autoModel: true }])).toBe("openai");
  });
});

describe("a /model pick of a provider with no key opens that provider's key field (FR-03, PWR-19)", () => {
  it("typed `/model together <model>`: the key field for Together AI, then the key is stored and the switch completes", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, `/model together ${TOGETHER_MODEL}`);

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI needs an API key"));
    const asked = lastFrame() ?? "";
    expect(asked).toContain(`paste it to switch to ${TOGETHER_MODEL}`);
    expect(asked).not.toContain("couldn't complete");
    expect(asked).not.toContain("TUI-PROVIDER-001");
    expect(controller.switchModel).not.toHaveBeenCalled();

    await settle();
    stdin.write(TEST_KEY);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain(TEST_KEY);
    stdin.write("\r");

    await vi.waitFor(() => expect(controller.loginApiKey).toHaveBeenCalledWith("together", TEST_KEY));
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", TOGETHER_MODEL));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`✓ model → together/${TOGETHER_MODEL}`));
    expect(lastFrame() ?? "").toContain(`✓ together API key saved. Switching to ${TOGETHER_MODEL}…`);
    expect(lastFrame() ?? "").not.toContain(TEST_KEY);
  });

  it("the picker: Together AI → its first model opens the same field; Esc saves nothing and says the model is unchanged", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    expect(controller.refreshModelOptions).toHaveBeenCalledTimes(1); // asks local servers as the picker opens
    await settle();
    stdin.write("2"); // a digit only highlights the row; Enter opens it
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI — pick a model"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI needs an API key"));
    await settle();
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("no key saved — the model is unchanged."));
    expect(controller.loginApiKey).not.toHaveBeenCalled();
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("a message typed while the picker is open changes no model setting and is not split into the composer", async () => {
    const setAutoModel = vi.fn();
    const controller = Object.assign(scriptedController(), { setAutoModel });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    await settle();
    for (const ch of "add a test") {
      stdin.write(ch);
      await settle();
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: add a test▏"));
    stdin.write("\r");
    await pause();
    expect(lastFrame() ?? "").toContain("select model");
    expect(setAutoModel).not.toHaveBeenCalled();
    expect(controller.submit).not.toHaveBeenCalled();
    expect(controller.switchModel).not.toHaveBeenCalled();
    expect(controller.loginApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ["/model", "the picker opened on purpose"],
    ["/model fx-modle", "the picker a mistyped model name opened"],
  ])("%s: messages that start with a digit never reach a provider, a key field or a saved model (%s)", async (command) => {
    const { env, root } = authTestEnv();
    rmSync(path.join(env.OMEGA_HOME!, "auth.json")); // nothing is signed in: `/model` opens the provider list
    try {
      const setAutoModel = vi.fn();
      const controller = Object.assign(
        scriptedController([
          { vendor: "corp", label: "Corp", defaultModel: "fx-model", configured: true, via: "connect" },
          { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
          ...OPTIONS,
        ]),
        { setAutoModel },
      );
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={{ ...STATUS, model: "fx-model", vendor: "corp", keylessFallback: false }} columns={100} env={env} detectReusableLogins={NO_SAVED_LOGIN} />,
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, command);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
      await settle();
      for (const message of ["2 tests fail in the cart", "please look at them", "they are in cart.ts"]) {
        for (const ch of message) {
          stdin.write(ch);
          await settle();
        }
        await pause(COMPOSER_ALT_ENTER_MS + 10);
        stdin.write("\r");
        await pause();
      }
      expect(controller.switchModel).not.toHaveBeenCalled();
      expect(controller.loginApiKey).not.toHaveBeenCalled();
      expect(setAutoModel).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").toContain("no provider matches");
      expect(flat(lastFrame())).toContain("filter: 2 tests fail in the cart");
      expect(lastFrame() ?? "").not.toContain("needs an API key");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  describe("`/model openai/<model>` when OpenRouter lists that id too", () => {
    const listedTwice: readonly TuiModelOption[] = [
      { vendor: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-5.6-terra", configured: false, via: "none" },
      ...OPTIONS,
    ];
    const saveKey = async (stdin: { write: (s: string) => void }, lastFrame: () => string | undefined): Promise<void> => {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI needs an API key"));
      expect(lastFrame() ?? "").not.toContain("OpenRouter needs an API key");
      await settle();
      stdin.write(TEST_KEY);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
      stdin.write("\r");
    };

    it("asks for the key of the provider it names and saves it there", async () => {
      const controller = scriptedController(listedTwice);
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/model openai/gpt-5.6-terra");
      await saveKey(stdin, lastFrame);
      await vi.waitFor(() => expect(controller.loginApiKey).toHaveBeenCalledWith("openai", TEST_KEY));
      await vi.waitFor(() => expect(controller.switchModel.mock.calls[0]?.slice(0, 2)).toEqual(["openai", "gpt-5.6-terra"]));
    });

    it("typed on the start card, completes setup on the model it names", async () => {
      const controller = scriptedController(listedTwice);
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("how do you want to start?"));
      // Key by key: a long word that arrives in one piece may be a key, and the start card leaves it out.
      for (const key of "/model openai/gpt-5.6-terra") {
        stdin.write(key);
        await settle();
      }
      stdin.write("\r");
      await saveKey(stdin, lastFrame);
      await vi.waitFor(() => expect(controller.completeOnboarding).toHaveBeenCalledWith("openai", "gpt-5.6-terra"));
    });

    it("starts a refused session on the model it names", async () => {
      const retryStart = vi.fn(async () => ({ ok: true }));
      const controller = Object.assign(scriptedController(listedTwice), { hasStartupFailure: () => true, retryStart });
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/model openai/gpt-5.6-terra");
      await saveKey(stdin, lastFrame);
      await vi.waitFor(() => expect(retryStart).toHaveBeenCalledWith("openai", "gpt-5.6-terra"));
    });
  });

  it.each([
    ["/model mybox/small", "small"],
    ["/model mybox mybox/small", "mybox/small"],
    ["/model mybox", undefined],
  ])("typed `%s` starts a refused session there and saves the choice", async (line, model) => {
    const options: readonly TuiModelOption[] = [
      ...OPTIONS,
      { vendor: "mybox", label: "My box", defaultModel: "large", configured: true, via: "local" },
    ];
    const retryStart = vi.fn(async () => ({ ok: true, vendor: "mybox", model: model ?? "large" }));
    const controller = Object.assign(scriptedController(options), { hasStartupFailure: () => true, retryStart });
    const root = mkdtempSync(path.join(tmpdir(), "omega-refused-start-"));
    try {
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={root} env={{ OMEGA_HOME: path.join(root, "home") }} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, line);
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`✓ model → ${model?.startsWith("mybox/") ? model : `mybox/${model ?? "large"}`}`));
      expect(retryStart).toHaveBeenCalledWith("mybox", model);
      expect(controller.switchModel).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(path.join(root, ".omega", "chat.config.json"), "utf8"))).toMatchObject({ backend: "mybox" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a refused session that still cannot start says why", async () => {
    const options: readonly TuiModelOption[] = [{ vendor: "mybox", label: "My box", defaultModel: "large", configured: true, via: "local" }];
    const retryStart = vi.fn(async () => ({ ok: false, reason: "mybox could not start" }));
    const controller = Object.assign(scriptedController(options), { hasStartupFailure: () => true, retryStart });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model mybox small");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("mybox could not start"));
  });

  it("typed `/model openai gpt-4o` (p21): the OpenAI key field, not the refusal", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={80} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model openai gpt-4o");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI needs an API key"));
    expect(lastFrame() ?? "").toContain("paste it to switch to gpt-4o");
    expect(lastFrame() ?? "").not.toContain("not configured");
  });

  it("a key that another window saved since the list was made is used, and not asked for", async () => {
    const controller = scriptedController();
    controller.modelOptionsNow = () => OPTIONS.map((o) => (o.vendor === "openai" ? { ...o, configured: true, via: "connect" as const } : o));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model openai gpt-4o");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai", "gpt-4o"));
    expect(lastFrame() ?? "").not.toContain("needs an API key");
  });

  it("a local server row is not asked for a key: the pick goes to the controller, which asks the server", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model ollama");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("ollama", undefined));
    expect(lastFrame() ?? "").not.toContain("needs an API key");
  });

  it("first-run setup: picking a provider with no key on the model step opens its key field, and saving it completes setup", async () => {
    const controller = scriptedController([
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      { vendor: "together", label: "Together AI", defaultModel: TOGETHER_MODEL, configured: false, via: "none" },
    ]);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("how do you want to start?"));
    expect(controller.refreshModelOptions).toHaveBeenCalledTimes(1); // the chooser can offer a running local server
    await settle();
    stdin.write("2"); // guided setup
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/welcome/i));
    await settle();
    stdin.write("\r"); // → sign in
    await pause();
    await settle();
    stdin.write("\r"); // configured already → pick your AI
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI"));
    await settle();
    stdin.write("2");
    await pause();
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI needs an API key"));
    await settle();
    stdin.write(TEST_KEY);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.completeOnboarding).toHaveBeenCalledWith("together"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ setup complete — saved your together API key."));
  });
});

describe("/auth provider changes rebind the current TUI session", () => {
  it("calls the live controller and reports a session switch only after it succeeds", async () => {
    const { env, root } = authTestEnv();
    try {
      const controller = scriptedController([
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      ]);
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Multi-Provider Auth & Subscription Keyring"));
      stdin.write("j");
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai"));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ Active provider switched to openai for this session"));
      expect(lastFrame() ?? "").not.toContain("new sessions");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not claim a live switch when the controller rejects it", async () => {
    const { env, root } = authTestEnv();
    try {
      const controller = scriptedController([
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      ]);
      controller.switchModel.mockResolvedValue({ ok: false, reason: "OpenAI is unavailable in this session." });
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Multi-Provider Auth & Subscription Keyring"));
      stdin.write("j");
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai"));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("current session unchanged"));
      expect(lastFrame() ?? "").toContain("OpenAI is unavailable in this session.");
      expect(lastFrame() ?? "").not.toContain("✓ Active provider switched to openai for this session");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("states that the keyring choice is for new sessions when no live switch exists", async () => {
    const { env, root } = authTestEnv();
    try {
      const controller = scriptedController([
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      ]);
      Reflect.deleteProperty(controller, "switchModel");
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Multi-Provider Auth & Subscription Keyring"));
      stdin.write("j");
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("applies to new sessions"));
      expect(lastFrame() ?? "").toContain("current session unchanged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("closing setup with a key in the environment says it is not in use (FR-05)", () => {
  it("Esc: 'OpenAI key found (OPENAI_API_KEY), not in use — /model openai to use it.', not 'OpenAI is ready.'", async () => {
    const controller = scriptedController([
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      { vendor: "together", label: "Together AI", defaultModel: TOGETHER_MODEL, configured: false, via: "none" },
    ]);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={120} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("quick setup"));
    await settle();
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("setup closed — /getstarted reopens setup anytime. OpenAI key found (OPENAI_API_KEY), not in use — /model openai to use it."));
    expect(flat(lastFrame())).not.toContain("OpenAI is ready.");
  });
});

describe("/login <provider>: the key a person pastes there", () => {
  /** `/login together`, then the menu's first row: the key field of Together AI. */
  async function openLoginKeyField(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined): Promise<void> {
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/login together");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('connect "together"'));
    await settle();
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI needs an API key"));
    await settle();
  }
  async function paste(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, key: string): Promise<void> {
    stdin.write(key);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
  }

  it("is used at once when the chat has no model yet", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", undefined));
    expect(flat(lastFrame())).not.toContain("Your project model is unchanged");
  });

  it("names the key that is used first when the chat has no model yet", async () => {
    const controller = scriptedController();
    const save = controller.loginApiKey.getMockImplementation()!;
    controller.loginApiKey.mockImplementationOnce(async (vendor: string, key: string) => ({ ...(await save(vendor, key)), notInUse: "TOGETHER_API_KEY in the environment is used first." }));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", undefined));
    expect(flat(lastFrame())).toContain("together API key saved. TOGETHER_API_KEY in the environment is used first.");
  });

  it("leaves a model that is in use alone", async () => {
    const controller = scriptedController();
    const start = controller.start.bind(controller);
    controller.start = (h) => { void start(h); h.onStatus({ keylessFallback: false }); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={{ ...STATUS, keylessFallback: false }} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Your project model is unchanged"));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("replaces the key of the provider in use at once and keeps the model", async () => {
    const controller = scriptedController();
    const inUse = { model: TOGETHER_MODEL, providerId: TOGETHER_MODEL, vendor: "together", keylessFallback: false };
    const start = controller.start.bind(controller);
    controller.start = (h) => { void start(h); h.onStatus(inUse); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={{ ...STATUS, ...inUse }} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", TOGETHER_MODEL));
  });

  it("is not called in use when another key of that provider is read first", async () => {
    const controller = scriptedController();
    const notInUse = "TOGETHER_API_KEY in the environment is used first. To use the new key, remove that variable and start omega again.";
    controller.loginApiKey.mockImplementationOnce(async (vendor: string) => ({ ok: true, vendor, notInUse }));
    const inUse = { model: TOGETHER_MODEL, providerId: TOGETHER_MODEL, vendor: "together", keylessFallback: false };
    const start = controller.start.bind(controller);
    controller.start = (h) => { void start(h); h.onStatus(inUse); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={{ ...STATUS, ...inUse }} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`together API key saved. ${notInUse}`));
    expect(flat(lastFrame())).not.toContain("Keeping");
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("is asked for again when the provider refuses it, and the right key then works", async () => {
    const controller = scriptedController();
    const notice = "Together AI did not accept this key (HTTP 401). Nothing was saved. Copy the whole key and paste it again.";
    controller.loginApiKey.mockImplementationOnce(async (vendor: string) => ({ ok: false, vendor, notice, keyRefused: true }));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, "test-wrong-key");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(notice));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI needs an API key"));
    await settle();
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.loginApiKey).toHaveBeenLastCalledWith("together", TEST_KEY));
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", undefined));
  });
});
