import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { FIELD_HINT } from "./components/choice-hint.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createDemoTuiController, createMockTuiController, DEMO_STATUS_LABEL } from "./mock-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { ChatTuiController, TuiDisplayPreferences, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const roots: string[] = [];
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const STATUS: TuiStatus = { model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function mount(controller: ChatTuiController, opts: { onboarding?: boolean; config?: object; saved?: object } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tui2-controls-")); roots.push(root);
  const workspaceRoot = path.join(root, "ws"); const omegaHome = path.join(root, "omega");
  for (const dir of [workspaceRoot, omegaHome]) mkdirSync(dir);
  if (opts.config) writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify({ terminalPreferences: opts.config }));
  if (opts.saved) writeFileSync(path.join(omegaHome, "tui-preferences.json"), JSON.stringify(opts.saved));
  return render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} onboarding={opts.onboarding ?? false}
    workspaceRoot={workspaceRoot} env={{ HOME: path.join(root, "home"), OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(root, "brain") }}
    keymapStore={{ load: () => ({}), save: () => {} }} detectReusableLogins={() => ["codex"]} />);
}
async function slash(stdin: { write(s: string): void }, frame: () => string | undefined, line: string) {
  stdin.write(line); await vi.waitFor(() => expect(frame() ?? "").toContain(line));
  await tick(); await new Promise((r) => setTimeout(r, 80));
  if (/(?:· esc(?: dismiss)?|Esc back)[\s─…╯│]*$/mu.test(frame() ?? "")) stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(frame() ?? "").not.toMatch(/esc dismiss|Enter chooses/iu));
  await new Promise((r) => setTimeout(r, COMPOSER_ALT_ENTER_MS + 20)); stdin.write("\r");
}
function controller(extra: Partial<ChatTuiController> = {}): ChatTuiController {
  return { start(h) { h.onStatus({ busy: false, statusLabel: "ready" }); }, stop() {}, submit() {}, interrupt() {}, resolveApproval() {}, ...extra };
}
const CONSOLE = "Anthropic Console";
/** From the tour, whose second step opens the ways to connect. */
async function wizardMenu(stdin: { write(s: string): void }, frame: () => string | undefined) {
  await vi.waitFor(() => expect(frame() ?? "").toContain("step 1/6")); await tick(); stdin.write("\r");
  await vi.waitFor(() => expect(frame() ?? "").toContain("step 2/6")); await tick(); stdin.write("\r");
  await vi.waitFor(() => expect(frame() ?? "").toContain("more accounts, your own server")); await new Promise((r) => setTimeout(r, 60));
}
/** A way by its digit, or an account behind "Something else" by its name. */
async function choose(stdin: { write(s: string): void }, frame: () => string | undefined, way: string) {
  if (/^\d$/u.test(way)) { stdin.write(way); return; }
  stdin.write("7");
  await vi.waitFor(() => expect(frame() ?? "").toContain("Another service with its own address")); await new Promise((r) => setTimeout(r, 60));
  stdin.write(way);
  await vi.waitFor(() => expect(frame() ?? "").toContain(`❯ ${way}`)); stdin.write("\r");
}
/** A key that does not say its company, so the list asks for it. */
async function paste(stdin: { write(s: string): void }, frame: () => string | undefined) {
  await vi.waitFor(() => expect(frame() ?? "").toContain(FIELD_HINT)); await tick();
  stdin.write("synthetic-example-value"); await tick(); stdin.write("\r");
  await vi.waitFor(() => expect(frame() ?? "").toContain("Which company is this key from?")); await new Promise((r) => setTimeout(r, 60));
  stdin.write("anthropic");
  await vi.waitFor(() => expect(frame() ?? "").toContain("❯ Anthropic")); stdin.write("\r");
}

describe("TUI2 supported onboarding and reason paths", () => {
  for (const choice of ["4", CONSOLE]) it(`demo onboarding refuses menu choice ${choice} before an action starts`, async () => {
    const base = createDemoTuiController({ schedule: () => {} });
    const loginApiKey = vi.fn(base.loginApiKey!); const openAnthropicConsole = vi.fn(base.openAnthropicConsole!);
    const { stdin, lastFrame } = mount({ ...base, loginApiKey, openAnthropicConsole }, { onboarding: true });
    await wizardMenu(stdin, lastFrame); await choose(stdin, lastFrame, choice);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the demo signs nothing in"));
    expect(lastFrame() ?? "").not.toMatch(/opening.*browser|Enter saves|looking for a saved login/);
    expect(loginApiKey).not.toHaveBeenCalled(); expect(openAnthropicConsole).not.toHaveBeenCalled();
  });
  for (const choice of ["4", CONSOLE]) it(`successful key entry via choice ${choice} keeps a refused setup's reason`, async () => {
    let connected = (): void => {};
    const loginApiKey = vi.fn(async () => { connected(); return { ok: true, vendor: "anthropic" }; });
    const completeOnboarding = vi.fn(() => ({ ok: false as const, reason: "synthetic setup refusal after auth" }));
    const openAnthropicConsole = vi.fn(async () => ({ url: "https://example.invalid/console" }));
    const start: ChatTuiController["start"] = (h) => {
      h.onStatus({ busy: false, statusLabel: "ready" });
      connected = () => h.onModelOptions([{ vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "connect" }]);
    };
    const { stdin, lastFrame } = mount(controller({ start, loginApiKey, completeOnboarding, openAnthropicConsole }), { onboarding: true });
    await wizardMenu(stdin, lastFrame); await choose(stdin, lastFrame, choice); await paste(stdin, lastFrame);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Anthropic is connected.")); await new Promise((r) => setTimeout(r, 900));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("synthetic setup refusal after auth."));
    expect(lastFrame() ?? "").not.toMatch(/TUI-PROVIDER-002|setup complete/);
    expect(completeOnboarding).toHaveBeenCalledWith("anthropic", "claude-opus-4-8");
    expect(openAnthropicConsole).toHaveBeenCalledTimes(choice === CONSOLE ? 1 : 0);
  });
  it("connecting a model from the demo's guide shows its refusal, without opening key entry", async () => {
    const demo = createDemoTuiController({ schedule: () => {} });
    const completeOnboarding = vi.fn(demo.completeOnboarding!);
    const { stdin, lastFrame } = mount({ ...demo, completeOnboarding }, { onboarding: true });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 1/6")); await tick(); stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 2/6")); await tick(); stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Skip this step")); await tick(); stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 3/6")); await tick();
    expect(lastFrame() ?? "").not.toContain("(demo)"); // its models are not connected, so none is offered
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server")); await new Promise((r) => setTimeout(r, 60)); stdin.write("4");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the demo signs nothing in"));
    expect(lastFrame() ?? "").not.toContain(FIELD_HINT);
    expect(completeOnboarding).not.toHaveBeenCalled();
  });
  it("a reason is redacted and terminal controls are removed before display", async () => {
    const fixture = ["sk", "ant", "test", "PRIVATEVALUE"].join("-");
    const reason = `provider refused\nAuthorization: Bearer ${fixture}\u001b[31m`;
    const { stdin, lastFrame } = mount(controller({ loginApiKey: async () => ({ ok: false, reason }) }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything")); await slash(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server")); await new Promise((r) => setTimeout(r, 60)); stdin.write("4"); await paste(stdin, lastFrame);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("provider refused"));
    expect(lastFrame() ?? "").not.toContain(fixture); expect(lastFrame() ?? "").not.toContain("\u001b[31m");
    expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("Pick another way to connect below");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server"));
  });
  for (const reason of [undefined, "", "   "]) it(`missing reason ${JSON.stringify(reason)} retains the recovery fallback`, async () => {
    const { stdin, lastFrame } = mount(controller({ loginApiKey: async () => ({ ok: false, ...(reason !== undefined ? { reason } : {}) }) }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything")); await slash(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server")); await new Promise((r) => setTimeout(r, 60)); stdin.write("4"); await paste(stdin, lastFrame);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Saving the key couldn't complete"));
    expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("Pick another way to connect below");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server"));
  });
});

describe("TUI2 vim precedence and remote display settings", () => {
  for (const [config, expected] of [[{ vimMode: true, keymap: "default" }, true], [{ vimMode: false, keymap: "vim" }, false]] as const) {
    it(`explicit vimMode ${expected} wins over keymap`, async () => {
      const seen: TuiDisplayPreferences[] = [];
      const { lastFrame } = mount(controller({ syncDisplayPreferences(p) { seen.push(p); } }), { config });
      await vi.waitFor(() => expect(seen.at(-1)?.vim).toBe(expected));
      expect((lastFrame() ?? "").includes("vim: writing")).toBe(expected);
    });
  }
  it("remote vim assignments change this composer but unrelated config reaches the server", async () => {
    const seen: TuiDisplayPreferences[] = []; const sent: string[] = [];
    const c = controller({ controllerIdentity: { kind: "remote", origin: "https://example.invalid" }, syncDisplayPreferences(p) { seen.push(p); }, dispatchSlash(text) { sent.push(text); } });
    const { stdin, lastFrame } = mount(c);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await slash(stdin, lastFrame, "/config vim=on"); await vi.waitFor(() => expect(seen.at(-1)?.vim).toBe(true));
    await slash(stdin, lastFrame, "/settings keymap=default"); await vi.waitFor(() => expect(seen.at(-1)?.vim).toBe(false));
    expect(sent).toEqual([]);
    await slash(stdin, lastFrame, "/config statusline=false"); await vi.waitFor(() => expect(sent).toEqual(["/config statusline=false"]));
  });
  it("keymap default when vim is already off does not toggle it on", async () => {
    const seen: TuiDisplayPreferences[] = [];
    const { stdin, lastFrame } = mount(controller({ syncDisplayPreferences(p) { seen.push(p); } }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything")); await slash(stdin, lastFrame, "/keymap default");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Vim keys are already off")); expect(seen.at(-1)?.vim).toBe(false);
  });
});

describe("TUI2 demo idle frames", () => {
  it("a backend command settled by the App still has the demo label", async () => {
    const demo = createDemoTuiController({ schedule: () => {} });
    const { stdin, lastFrame } = mount({ ...demo, dispatchSlash: async () => {} });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(DEMO_STATUS_LABEL));
    await slash(stdin, lastFrame, "/config statusline=false");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(DEMO_STATUS_LABEL));
    await new Promise((r) => setTimeout(r, 100));
    const statusLine = (lastFrame() ?? "").split("\n").filter((row) => /demo — scripted, no model|\bready\b/.test(row)).at(-1) ?? "";
    expect(statusLine).toContain(DEMO_STATUS_LABEL); expect(statusLine).not.toMatch(/\bready\b/);
  });
  it("control: the render-test mock still labels an interruption normally", () => {
    const statuses: Partial<TuiStatus>[] = [];
    const mock = createMockTuiController({ schedule: () => {} });
    mock.start({ onStatus: (s) => { statuses.push(s); }, onModelOptions() {}, onStreamEnd() {}, onExit() {}, onMessage() {}, onStreamDelta() {}, onTool() {}, onThinking() {}, onApproval() {} });
    mock.submit("fixture task"); mock.interrupt(); expect(statuses.at(-1)?.statusLabel).toBe("interrupted");
  });
});
