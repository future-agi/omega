import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProviderListedModels, setProviderListedModels } from "../../../connect/models-dev.js";
import { VENDOR_PROFILES } from "../../../connect/vendor-metadata.js";
import { setManagedSettingsSystemPathForTests } from "../../managed-settings.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { modelsForVendor } from "../model-catalog.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiModelOption } from "../types.js";
import { connectProviderRowLabel, ModelPicker, modelPickerAction, modelRowNotes, type ModelPickerProps } from "./ModelPicker.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  resetProviderListedModels();
  setManagedSettingsSystemPathForTests(undefined);
});

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ESC = "\u001b";
const own = (vendor: string, model: string, more: Partial<TuiModelOption> = {}): TuiModelOption => ({ vendor, label: vendor, defaultModel: model, configured: true, via: "connect", ...more });
const openai: TuiModelOption = { vendor: "openai", label: "OpenAI", defaultModel: VENDOR_PROFILES.openai.defaultModel, configured: true, via: "env" };
const anthropic: TuiModelOption = { vendor: "anthropic", label: "Anthropic", defaultModel: VENDOR_PROFILES.anthropic.defaultModel, configured: false, via: "none" };
const groq: TuiModelOption = { vendor: "groq", label: "Groq", defaultModel: "x", configured: false, via: "none" };
const echo: TuiModelOption = { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" };

function picker(props: Partial<ModelPickerProps> = {}) {
  const calls = { onSelect: vi.fn(), onSelectModel: vi.fn(), onKeep: vi.fn(), onLogin: vi.fn(), onCancel: vi.fn() };
  const element = (more: Partial<ModelPickerProps> = {}) => (
    <ModelPicker theme={defaultTuiTheme} options={[openai, anthropic, groq, echo]} columns={100} terminalRows={40} env={{ HOME: "/nowhere" }} {...calls} {...props} {...more} />
  );
  const view = render(element());
  const frame = () => view.lastFrame() ?? "";
  return { ...view, ...calls, frame, again: (more: Partial<ModelPickerProps>) => view.rerender(element(more)), sees: (text: string) => vi.waitFor(() => expect(frame()).toContain(text)) };
}
const lines = (frame: string): readonly string[] => frame.split("\n").map((line) => line.trim()).filter(Boolean);
const marked = (frame: string): string => lines(frame).find((line) => line.startsWith("❯"))?.replace("❯ ", "") ?? "";
const at = (frame: string, text: string): number => lines(frame).findIndex((line) => line.includes(text));

describe("modelPickerAction", () => {
  it("moves within the list, takes with Enter or a digit, and leaves with Esc", () => {
    expect(modelPickerAction("", { escape: true }, 0, 3)).toEqual({ kind: "cancel" });
    expect(modelPickerAction("3", {}, 0, 3)).toEqual({ kind: "select", index: 2 });
    expect(modelPickerAction("4", {}, 0, 3)).toEqual({ kind: "noop" });
    expect(modelPickerAction("", { return: true }, 1, 3)).toEqual({ kind: "select", index: 1 });
    expect(modelPickerAction("", { downArrow: true }, 0, 3)).toEqual({ kind: "move", delta: 1 });
    expect(modelPickerAction("j", {}, 2, 3)).toEqual({ kind: "noop" });
    expect(modelPickerAction("k", {}, 0, 3)).toEqual({ kind: "noop" });
  });
});

describe("the list of models", () => {
  it("has the models that work now, by name, and no company that is not connected", () => {
    const { frame } = picker();
    expect(frame()).toContain("Choose a model");
    expect(marked(frame())).toBe(openai.defaultModel);
    expect(frame()).not.toContain("Anthropic");
    expect(frame()).not.toContain("Groq");
    expect(frame()).not.toContain("echo");
    expect(lines(frame()).at(-2)).toBe("Connect another account or service");
    expect(frame()).not.toMatch(/[│╭╰●○]/u);
  });

  it("the one in use stands first, marked and named; Enter on it changes nothing", async () => {
    const { frame, stdin, onKeep, onSelectModel } = picker({ currentVendor: "openai", currentModel: "gpt-4o" });
    expect(marked(frame())).toMatch(/^gpt-4o +in use/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(onKeep).toHaveBeenCalledWith("openai", "gpt-4o"));
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("offers only models that can chat", () => {
    const { frame } = picker({ options: [own("shop", "gpt-image-2.5"), own("mall", "gpt-6.3-astra")], terminalRows: 60 });
    expect(frame()).toContain("gpt-6.3-astra");
    expect(frame()).not.toContain("gpt-image-2.5");
  });

  it("Down and Enter take another model of the same account", async () => {
    const { stdin, frame, onSelectModel } = picker({ options: [own("one", "gpt-6.3"), own("two", "gpt-5.5")] });
    expect(marked(frame())).toMatch(/^gpt-6\.3 +one/u); // two accounts, so each line names its own
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toMatch(/^gpt-5\.5 +two/u));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelectModel).toHaveBeenCalledWith("two", "gpt-5.5"));
  });

  it("typing finds a model by its name over all accounts, the working one before one that needs a key", async () => {
    const { stdin, frame, sees, onSelectModel } = picker({ options: [groq, anthropic, own("local-18317", anthropic.defaultModel)] });
    stdin.write(anthropic.defaultModel);
    await sees("needs a key");
    expect(marked(frame())).toMatch(new RegExp(`^${anthropic.defaultModel} +local-18317$`, "u"));
    expect(at(frame(), "❯")).toBeLessThan(at(frame(), "needs a key"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelectModel).toHaveBeenCalledWith("local-18317", anthropic.defaultModel));
  });

  it("typing finds a company that is not connected, and Enter asks for what is missing", async () => {
    const { stdin, frame, sees, onSelect } = picker();
    stdin.write("groq");
    await sees("needs a key");
    expect(marked(frame())).toMatch(/^Groq +needs a key/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith("groq"));
  });

  it("a name that no list has can be used with an account, but not by Enter alone", async () => {
    const { stdin, sees, frame, onSelectModel, onLogin } = picker();
    stdin.write("brand-new-model-9\r");
    await sees("Use the name brand-new-model-9");
    expect(frame()).not.toContain("❯");
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onLogin).not.toHaveBeenCalled();
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toMatch(/^Use the name/u));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelectModel).toHaveBeenCalledWith("openai", "brand-new-model-9"));
  });

  it("the last line opens the ways to connect, also while something is searched", async () => {
    const { stdin, frame, onLogin } = picker({ options: [own("one", "gpt-6.3")] });
    stdin.write("zz9");
    await vi.waitFor(() => expect(frame()).toContain("Search: zz9"));
    stdin.write(UP);
    await vi.waitFor(() => expect(marked(frame())).toBe("Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
  });

  it("Esc leaves without a change", async () => {
    const { stdin, onCancel } = picker();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("with nothing connected there is one thing to do", async () => {
    const { frame, stdin, onLogin } = picker({ options: [anthropic, groq, echo] });
    expect(frame()).toContain("None is connected yet.");
    expect(marked(frame())).toBe("Connect a model");
    stdin.write("\r");
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
  });

  it("lets Omega choose, and looks for new models without closing", async () => {
    const onSelectAuto = vi.fn();
    const onRefresh = vi.fn(async () => "model list updated: +2 new (gpt-7, o9)");
    const { stdin, frame, sees } = picker({ options: [own("one", "gpt-6.3")], onSelectAuto, onRefresh });
    stdin.write(DOWN);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Look for new models"));
    stdin.write("\r");
    await sees("+2 new");
    expect(onRefresh).toHaveBeenCalledOnce();
    stdin.write(UP);
    await vi.waitFor(() => expect(marked(frame())).toBe("Let Omega choose the model each time"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelectAuto).toHaveBeenCalledOnce());
  });

  it("after an account was connected: only its models, and no other line", () => {
    const { frame } = picker({ options: [openai, own("shop", "gpt-6.3")], account: "shop" });
    expect(frame()).toContain("shop is connected. Choose a model:");
    expect(marked(frame())).toBe("gpt-6.3");
    expect(frame()).not.toContain("Connect another account or service");
    expect(frame()).not.toContain(openai.defaultModel);
  });

  it("a model that managed settings do not allow, or that the account does not have, is found but not offered", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-list-policy-"));
    try {
      const file = path.join(dir, "managed.json");
      writeFileSync(file, JSON.stringify({ models: { allowlist: ["gpt-4o"] } }));
      setManagedSettingsSystemPathForTests(file);
      setProviderListedModels({ openai: ["gpt-4o"] }, {});
      const { frame, stdin, sees, onSelectModel } = picker();
      expect(marked(frame())).toMatch(/^gpt-4o/u);
      expect(frame()).not.toContain(openai.defaultModel);
      stdin.write(openai.defaultModel);
      await sees("managed policy");
      stdin.write("\r");
      await new Promise((done) => setTimeout(done, 60));
      expect(onSelectModel).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([24, 20])("fits into a terminal of %s rows with every line reachable", async (terminalRows) => {
    const { frame, stdin } = picker({ terminalRows, columns: 80 });
    const all = modelsForVendor("openai", openai.defaultModel).length;
    expect(all).toBeGreaterThan(20);
    expect(frame().split("\n").length).toBeLessThanOrEqual(terminalRows - 6);
    for (let i = 0; i < 25; i += 1) stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).not.toBe(openai.defaultModel));
    expect(frame().split("\n").length).toBeLessThanOrEqual(terminalRows - 6);
    expect(frame()).toContain("Enter chooses · Esc back");
  });
});

describe("words of the list", () => {
  it("the last line says whether something is connected", () => {
    expect(connectProviderRowLabel([openai])).toBe("Connect another account or service");
    expect(connectProviderRowLabel([anthropic, echo])).toBe("Connect a model");
  });
  it("says what a person should know about a model", () => {
    expect(modelRowNotes({ isNew: true, isDeprecated: true })).toEqual(["new", "deprecated"]);
    expect(modelRowNotes({ managedPolicyReason: "ask your admin" })).toEqual(["ask your admin"]);
    expect(modelRowNotes({})).toEqual([]);
  });
});

describe("what a person sees in the whole list", () => {
  it("has the models of before right behind the one in use, the latest first", () => {
    const { frame } = picker({
      options: [own("shop", "kimi-k3"), openai],
      currentVendor: "openai",
      currentModel: openai.defaultModel,
      used: [`openai:${openai.defaultModel}`, "shop:kimi-k3"],
    });
    const rows = lines(frame()).filter((line) => /in use|kimi-k3/u.test(line));
    expect(rows[0]).toContain("in use");
    expect(at(frame(), "kimi-k3")).toBe(at(frame(), "in use") + 1);
  });

  it("says which model its service does not have, and offers another one", () => {
    const { frame } = picker({ options: [own("shop", "gpt-9")], account: "shop", openedItself: true, currentVendor: "shop", currentModel: "gpt-9", listed: ["gpt-9", "gpt-5.5", "gpt-4o"], refused: ["gpt-9"] });
    expect(frame()).toContain("shop does not have gpt-9 for you. Choose another model:");
    expect(marked(frame())).toMatch(/^gpt-5\.5/u);
    expect(lines(frame()).filter((line) => line.includes("gpt-9"))).toHaveLength(1);
  });

  it("says whose a found model is when other companies have it too", async () => {
    const view = picker({ options: [openai, anthropic] });
    expect(marked(view.frame())).not.toContain("OpenAI");
    view.stdin.write("gpt-6");
    await view.sees("Search: gpt-6");
    expect(marked(view.frame())).toMatch(/OpenAI$/u);
  });
});
