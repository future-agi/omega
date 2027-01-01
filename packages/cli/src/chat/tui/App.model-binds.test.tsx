import { messageBoxText } from "./message-box.test-helper.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { runModelRegistryArgv } from "./model-registry-slash.js";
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
  if (/(?:· esc(?: dismiss)?|Esc back)[\s│─╯…]*$/mu.test(lastFrame() ?? "")) stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/esc dismiss|Enter (?:chooses|sends)/iu));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, `/model together ${TOGETHER_MODEL}`);

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("A key of Together AI"));
    const asked = lastFrame() ?? "";
    expect(asked).toContain(`A key of Together AI, for ${TOGETHER_MODEL}`);
    expect(asked).not.toContain("couldn't complete");
    expect(asked).not.toContain("TUI-PROVIDER-001");
    expect(controller.switchModel).not.toHaveBeenCalled();

    await settle();
    stdin.write(TEST_KEY);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain(TEST_KEY);
    stdin.write("\r");

    await vi.waitFor(() => expect(controller.loginApiKey).toHaveBeenCalledWith("together", TEST_KEY, expect.anything()));
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", TOGETHER_MODEL));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`✓ ${TOGETHER_MODEL} answers`));
    expect(lastFrame() ?? "").toContain(`✓ Together AI API key saved. Switching to ${TOGETHER_MODEL}…`);
    expect(lastFrame() ?? "").not.toContain(TEST_KEY);
  });

  it("the picker: a model of Together AI, found by its name, opens the same field; Esc is one step back, and nothing is saved", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    expect(controller.refreshModelOptions).toHaveBeenCalledTimes(1); // asks local servers as the picker opens
    await settle();
    stdin.write(TOGETHER_MODEL);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI, needs a key"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`A key of Together AI, for ${TOGETHER_MODEL}`));
    await settle();
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    expect(controller.loginApiKey).not.toHaveBeenCalled();
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("typed `/model openai gpt-4o` (p21): the OpenAI key field, not the refusal", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={80} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/model openai gpt-4o");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("A key of OpenAI, for gpt-4o"));
    expect(lastFrame() ?? "").not.toContain("not configured");
  });

  it("a key that another window saved since the list was made is used, and not asked for", async () => {
    const controller = scriptedController();
    controller.modelOptionsNow = () => OPTIONS.map((o) => (o.vendor === "openai" ? { ...o, configured: true, via: "connect" as const } : o));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/model openai gpt-4o");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai", "gpt-4o"));
    expect(lastFrame() ?? "").not.toMatch(/Paste your .* key/u);
  });

  it("a local server row is not asked for a key: the pick goes to the controller, which asks the server", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/model ollama");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("ollama", undefined));
    expect(lastFrame() ?? "").not.toMatch(/Paste your .* key/u);
  });

  it("the setup tour: connecting another company on the model step, and saving its key completes setup", async () => {
    const controller = scriptedController([
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      { vendor: "together", label: "Together AI", defaultModel: TOGETHER_MODEL, configured: false, via: "none" },
    ]);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/welcome/i));
    expect(controller.refreshModelOptions).toHaveBeenCalledTimes(1); // the menu can offer a running local server
    await settle();
    stdin.write("\r"); // → sign in
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected"));
    await settle();
    stdin.write("\r"); // → the model step
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect another account or service"));
    await settle();
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server"));
    await settle();
    stdin.write("4"); // API key
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("It stays hidden"));
    await settle();
    stdin.write(TEST_KEY);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Which company is this key from?"));
    await settle();
    stdin.write("together");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Together AI"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI is connected."));
    await pause(900);
    expect(controller.completeOnboarding).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.completeOnboarding).toHaveBeenCalledWith("together", TOGETHER_MODEL));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("✓ Together AI API key saved."));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`✓ ${TOGETHER_MODEL} answers`));
    expect(lastFrame() ?? "").not.toMatch(/step \d\/6/u);
  });
});

describe("an account that is taken in the list of accounts is used in the chat that is open", () => {
  it("calls the live controller and reports a session switch only after it succeeds", async () => {
    const { env, root } = authTestEnv();
    try {
      const controller = scriptedController([
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      ]);
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Accounts[^]*OpenAI/u));
      stdin.write("\u001b[B");
      stdin.write("\r"); // what can be done with this login
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Use this one"));
      await new Promise((resolve) => setTimeout(resolve, 650)); // right behind the Enter that opened it, the next one takes nothing
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai", undefined));
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/ answers (?:now|from now on)/u));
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
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Accounts[^]*OpenAI/u));
      stdin.write("\u001b[B");
      stdin.write("\r"); // what can be done with this login
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Use this one"));
      await new Promise((resolve) => setTimeout(resolve, 650)); // right behind the Enter that opened it, the next one takes nothing
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("openai", undefined));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is unavailable in this session."));
      expect(lastFrame() ?? "").not.toMatch(/ answers (?:now|from now on)/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("claims nothing while the chat is still starting", async () => {
    const { env, root } = authTestEnv();
    try {
      const controller = scriptedController([
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
      ]);
      Reflect.deleteProperty(controller, "switchModel");
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
      await submitSlashLine(stdin, lastFrame, "/auth");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Accounts[^]*OpenAI/u));
      stdin.write("\u001b[B");
      stdin.write("\r"); // what can be done with this login
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Use this one"));
      await new Promise((resolve) => setTimeout(resolve, 650)); // right behind the Enter that opened it, the next one takes nothing
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("model switching is not available yet (still starting up)."));
      expect(lastFrame() ?? "").not.toMatch(/ answers (?:now|from now on)/u);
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/welcome/i));
    await settle();
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("setup closed — /getstarted reopens setup anytime. OpenAI key found (OPENAI_API_KEY), not in use — /model openai to use it."));
    expect(flat(lastFrame())).not.toContain("OpenAI is ready.");
  });
});

describe("a typed model name that no connected account is known to have", () => {
  it("is asked for at the connected services first; then the line says who has it, and the field names where the key goes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-typed-name-"));
    const env = { HOME: root, OMEGA_HOME: root, VITEST: "1" } as NodeJS.ProcessEnv;
    const asked: string[] = [];
    let slowness = 0;
    const service = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.3-astra", object: "model" }, { id: "own-small", object: "model" }] }));
      }, slowness);
    });
    await new Promise<void>((ready) => { service.listen(0, "127.0.0.1", ready); });
    try {
      const { port } = service.address() as AddressInfo;
      await runModelRegistryArgv(["providers", "add", "--openai-compatible", `http://127.0.0.1:${port}/v1`, "--id", "shop", "--keyless", "--default-model", "own-small"], { env });
      expect(asked).toEqual([]);
      const options: TuiModelOption[] = [
        { vendor: "openai", label: "OpenAI", defaultModel: "gpt-6.3-astra", configured: false, via: "none" },
        { vendor: "together", label: "Together AI", defaultModel: TOGETHER_MODEL, configured: false, via: "none" },
        { vendor: "shop", label: "shop", defaultModel: "own-small", configured: true, via: "connect" },
      ];
      const controller = { ...scriptedController(options), modelOptionsNow: () => options };
      vi.stubEnv("OMEGA_HOME", root);
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} env={env} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ask anything|connect a model/iu));
      await submitSlashLine(stdin, lastFrame, "/model gpt-6.3-astra");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("shop", "gpt-6.3-astra"));
      expect(asked).toEqual(["GET /v1/models"]);
      expect(lastFrame() ?? "").not.toContain("A key of OpenAI");

      await submitSlashLine(stdin, lastFrame, `/model ${TOGETHER_MODEL}`);
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`None of your accounts has ${TOGETHER_MODEL}. Together AI has it, with a key of its own.`));
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`A key of Together AI, for ${TOGETHER_MODEL}. It is sent to api.together.xyz.`));
      await pause(200);
      stdin.write("\u001b");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
      await pause(200);
      stdin.write("\u001b");
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("Choose a model"));

      // A company's name alone is no model: its key is asked for at once, and Esc changes nothing.
      const before = asked.length;
      await submitSlashLine(stdin, lastFrame, "/model together");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("A key of Together AI. It is sent to api.together.xyz."));
      expect(flat(lastFrame())).not.toContain("None of your accounts has together");
      expect(asked).toHaveLength(before);
      await pause(200);
      stdin.write("\u001b");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("no key saved — the model is unchanged."));

      // The box is free while a slow service is asked: what is typed there stays there, and no field for a key opens over it.
      slowness = 600;
      await submitSlashLine(stdin, lastFrame, `/model ${TOGETHER_MODEL}`);
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`Asking your services for ${TOGETHER_MODEL}…`));
      for (const letter of "please count the beds in the house") { stdin.write(letter); await pause(25); }
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`with a key of its own: /model together ${TOGETHER_MODEL}`));
      expect(lastFrame() ?? "").not.toContain("A key of Together AI");
      expect(flat(lastFrame())).toContain("please count the beds in the house");
    } finally {
      vi.unstubAllEnvs();
      await new Promise((closed) => service.close(closed));
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a saved model that its service does not have any more", () => {
  it("one line says so over the models that are there, and the chosen one is used and saved from then on", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-model-gone-"));
    const env = { HOME: root, OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
    mkdirSync(env.OMEGA_HOME!, { recursive: true });
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), JSON.stringify({ backend: "groq", model: "gone-1" }));
    try {
      const controller = scriptedController([{ vendor: "groq", label: "Groq", defaultModel: "gone-1", configured: true, via: "connect" }]);
      const start = controller.start.bind(controller);
      let handlers: TuiEventHandlers | undefined;
      controller.start = (h) => { handlers = h; void start(h); h.onStatus({ keylessFallback: false, vendor: "groq", model: "gone-1" }); };
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={{ ...STATUS, keylessFallback: false, vendor: "groq", model: "gone-1" }} columns={100} env={env} workspaceRoot={root} detectReusableLogins={NO_SAVED_LOGIN} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ask anything|connect a model/iu));
      handlers!.onTextReturned?.("hello again");
      handlers!.onModelRefused?.({ vendor: "groq", model: "gone-1" });
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Groq does not have gone-1 for you."));
      expect(lastFrame() ?? "").not.toContain("❯ gone-1");
      await pause(900);
      stdin.write("compound");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Search: compound"));
      stdin.write("\u001b[B"); // a name that no list has takes an arrow first
      await pause(400);
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("groq", expect.stringContaining("compound")));
      const used = controller.switchModel.mock.calls[0]![1] as string;
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("hello again"));
      await vi.waitFor(() => expect(JSON.parse(readFileSync(path.join(env.OMEGA_HOME!, "config.json"), "utf8"))).toMatchObject({ backend: "groq", model: used }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a message that was sent before any model was connected", () => {
  it("is sent with the model that was chosen, and no other is used before", async () => {
    const TWO = ["gpt-6.3-astra", "gpt-5.5"] as const;
    const controller = scriptedController([{ vendor: "groq", label: "Groq", defaultModel: TWO[0], configured: false, via: "none" }]);
    const order: string[] = [];
    const switchNow = controller.switchModel.getMockImplementation()!;
    controller.switchModel.mockImplementation(async (vendor: string, modelId?: string) => {
      await pause(80); // a switch asks for credentials first
      order.push(`switch ${modelId ?? "default"}`);
      return switchNow(vendor, modelId);
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ask anything|First connect a model/u));
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    await pause(COMPOSER_ALT_ENTER_MS + 10);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server"));
    expect(order).toEqual([]);
    await pause(900);
    for (const row of ["Claude", "GitHub Copilot", "API key"]) {
      stdin.write("\u001b[B");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`❯ ${row}`));
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("It stays hidden"));
    stdin.write("gsk_test");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    await pause(400);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Groq is connected."));
    await pause(900);
    expect(order).toEqual([]);
    stdin.write("compound"); // another model of the same account
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: compound/u));
    stdin.write("\u001b[B");
    await pause();
    stdin.write("\r");
    await vi.waitFor(() => expect(order).toHaveLength(1), { timeout: 3_000 });
    expect(order[0]).toMatch(/^switch .*compound/u);
  });
});

describe("/login <provider>: the key a person pastes there", () => {
  /** `/login together`, then "API key": the key field of Together AI. */
  async function openLoginKeyField(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined): Promise<void> {
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ask anything|First connect a model/u));
    await submitSlashLine(stdin, lastFrame, "/login together");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('connect "together"'));
    await settle();
    stdin.write("4");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("A key of Together AI"));
    await settle();
  }
  async function paste(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, key: string): Promise<void> {
    stdin.write(key);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
  }

  it("takes the marked model of its company when the chat has no model yet, says so, and no list comes between", async () => {
    const controller = scriptedController();
    controller.modelOptionsNow = () => OPTIONS.map((option) => (option.vendor === "together" ? { ...option, configured: true, via: "connect" as const } : option));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("together", TOGETHER_MODEL));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`${TOGETHER_MODEL} answers. /model changes it.`));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ask anything/u));
    expect(lastFrame() ?? "").not.toContain("Choose a model");
    expect(controller.switchModel).toHaveBeenCalledTimes(1);
    expect(flat(lastFrame())).not.toContain("Your project model is unchanged");
  });

  it("names the key that is used first when the chat has no model yet", async () => {
    const controller = scriptedController();
    const save = controller.loginApiKey.getMockImplementation()!;
    controller.loginApiKey.mockImplementationOnce(async (vendor: string, key: string) => ({ ...(await save(vendor, key)), notInUse: "TOGETHER_API_KEY in the environment is used first." }));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI is connected."));
    expect(flat(lastFrame())).toContain("Together AI API key saved. TOGETHER_API_KEY in the environment is used first.");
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
    await pause(200);
    expect(lastFrame() ?? "").not.toContain("Choose a model"); // the model was chosen before
  });

  it("is said to be unchecked when the provider cannot be asked about it", async () => {
    const controller = scriptedController();
    const notChecked = "The together API key is saved, not checked. Your first question will show whether it works.";
    controller.loginApiKey.mockImplementationOnce(async (vendor: string) => ({ ok: true, vendor, notChecked }));
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await openLoginKeyField(stdin, lastFrame);
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`Together AI API key saved. ${notChecked}`));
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
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`Together AI API key saved. ${notInUse}`));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("A key of Together AI"));
    await settle();
    await paste(stdin, lastFrame, TEST_KEY);
    await vi.waitFor(() => expect(controller.loginApiKey).toHaveBeenLastCalledWith("together", TEST_KEY, expect.anything()));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Together AI is connected."));
  });
});
