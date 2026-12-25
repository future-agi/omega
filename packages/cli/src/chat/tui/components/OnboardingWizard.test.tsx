import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { OnboardingWizard, onboardingModelStepWindow, wizardAction, wizardBarrierLine, WIZARD_STEPS, WIZARD_STEP_COUNT, type WizardConnectorOption } from "./OnboardingWizard.js";
import { defaultTuiTheme } from "../theme.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import type { TuiModelOption } from "../types.js";

const options: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" }
];

const connectors: readonly WizardConnectorOption[] = [
  { id: "linear", label: "Linear", summary: "issues, projects & cycles", auth: "oauth", connected: false },
  { id: "line", label: "LINE", summary: "read & send LINE messages", auth: "api_key", connected: false },
  { id: "sms", label: "SMS (Twilio)", summary: "send & receive SMS/MMS", auth: "local-setup", connected: true }
];

const manyConnectors: readonly WizardConnectorOption[] = Array.from({ length: 120 }, (_, i) => ({
  id: `connector-${i + 1}`,
  label: `Connector ${String(i + 1).padStart(3, "0")}`,
  summary: `tools for connector ${i + 1}`,
  auth: "api_key",
  connected: false
}));

const start = { step: 0, modelSel: 0 } as const;
// Reference steps by name so the tests survive step insertions/reordering.
const MODEL = WIZARD_STEPS.indexOf("model");
const CONN = WIZARD_STEPS.indexOf("connectors");
const INDEX = WIZARD_STEPS.indexOf("index");
const LAST = WIZARD_STEP_COUNT - 1;

describe("the chooser does not eat what a new person types", () => {
  // REGRESSION GUARD for a first-run defect found by driving a real PTY, not by reading code.
  // A brand-new session opens on "how do you want to start?", which REPLACES the composer. Typing
  // "what files are in this folder?" and pressing Enter produced: the sentence appearing NOWHERE on
  // screen afterwards (0 occurrences in the raw capture), and the Enter being read as "choose option
  // 1" — which opened a browser to log in. The first thing a person said to the product was
  // destroyed, and something they never asked for happened instead.
  //
  // The trust ceremony already solved exactly this (TrustPrompt.onStrayInput, whose hint promises
  // "your typing is kept for your next message"). This is the same contract on the wizard.
  const chooser = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;

  it("hands printable text back instead of swallowing it", () => {
    const result = wizardAction("w", {}, { ...chooser }, 2);
    expect(result.effect).toEqual({ kind: "stray", text: "w" });
    // and it must NOT navigate: typing is not choosing
    expect(result.state.mode).toBe("choose");
    expect(result.state.modeSel).toBe(0);
  });

  it("still owns its own keys — 1, 2 and the arrows are navigation, not text", () => {
    expect(wizardAction("1", {}, { ...chooser, modeSel: 1 }, 2).state.modeSel).toBe(0);
    expect(wizardAction("1", {}, { ...chooser }, 2).effect).toBeUndefined();
    const two = wizardAction("2", {}, { ...chooser }, 2);
    expect(two.effect).toBeUndefined();
    expect([two.state.mode, two.state.modeSel]).toEqual(["choose", 1]);
    const down = wizardAction("", { downArrow: true }, { ...chooser }, 2);
    expect(down.effect).toBeUndefined();
    expect(down.state.modeSel).toBe(1);
  });

  it("does not hand back control bytes as if they were typing", () => {
    // Ink delivers control keys with a non-printable payload; those are not a sentence.
    // Esc legitimately closes the chooser, so assert on the KIND rather than on absence.
    expect(wizardAction("\u001b", { escape: true }, { ...chooser }, 2).effect).toEqual({ kind: "skip" });
    expect(wizardAction("\u0003", {}, { ...chooser }, 2).effect).toBeUndefined();
  });
});

describe("guided steps do not eat typed prose either (same contract as the chooser)", () => {
  // Audit follow-up: the chooser handed stray text back, but once the user picked the guided path the
  // step machine's fallthrough was `return { state }` — every letter of a typed question vanished.
  it("hands printable text back on every guided step instead of swallowing it", () => {
    for (let step = 0; step < WIZARD_STEP_COUNT; step += 1) {
      const state = { mode: "guided", step, modelSel: 0, connectorSel: 0 } as const;
      const result = wizardAction("w", {}, state, 2, 3);
      expect(result.effect, `step ${WIZARD_STEPS[step]}`).toEqual({ kind: "stray", text: "w" });
      expect(result.state.step, `step ${WIZARD_STEPS[step]} must not advance on text`).toBe(step);
    }
  });

  it("still owns its per-step keys — model-step digits, connectors space, index i are not text", () => {
    const digit = wizardAction("2", {}, { mode: "guided", step: MODEL, modelSel: 0, connectorSel: 0 }, 2, 3);
    expect(digit.effect).toBeUndefined();
    expect(digit.state.modelSel).toBe(1);
    expect(wizardAction(" ", {}, { mode: "guided", step: CONN, modelSel: 0, connectorSel: 0 }, 2, 3).effect)
      .toEqual({ kind: "addConnector", index: 0 });
    const index = wizardAction("i", {}, { mode: "guided", step: INDEX, modelSel: 0, connectorSel: 0 }, 2, 3);
    expect(index.effect).toBeUndefined();
    expect(index.state.pending).toBe("init");
    // …but the same digit on a step that does not own it IS text.
    expect(wizardAction("1", {}, { mode: "guided", step: 0, modelSel: 0, connectorSel: 0 }, 2, 3).effect)
      .toEqual({ kind: "stray", text: "1" });
  });

  it("does not hand back control bytes as if they were typing", () => {
    expect(wizardAction("", {}, { mode: "guided", step: 0, modelSel: 0, connectorSel: 0 }, 2, 3).effect).toBeUndefined();
  });
});

/** Feed a string one key at a time, the way a person types it, and collect every effect. */
function typeInto(text: string, state: Parameters<typeof wizardAction>[2], models = 2, conns = 3) {
  const effects: unknown[] = [];
  let current = state;
  for (const ch of text) {
    const key = ch === "\r" ? { return: true } : {};
    const result = wizardAction(ch === "\r" ? "" : ch, key, current, models, conns, true);
    current = result.state;
    if (result.effect !== undefined) { effects.push(result.effect); }
  }
  return { effects, state: current };
}

describe("prose typed at a wizard step never acts (typing barrier)", () => {
  const guided = (step: number) => ({ mode: "guided", step, modelSel: 0, connectorSel: 0 }) as const;
  const actions = (effects: readonly unknown[]) => effects.filter((e) => (e as { kind: string }).kind !== "stray");

  it("`list files⏎` on the index step does not run /init (it fired twice before)", () => {
    expect(actions(typeInto("list files\r", guided(INDEX)).effects)).toEqual([]);
  });

  it("`is this safe?⏎` — a sentence STARTING with i — does not run /init either", () => {
    const { effects, state } = typeInto("is this safe?\r", guided(INDEX));
    expect(actions(effects)).toEqual([]);
    expect(state.refusedEnter).toBe(true);
  });

  it("`fix 2 bugs⏎` on the model step picks no model", () => {
    expect(actions(typeInto("fix 2 bugs\r", guided(MODEL)).effects)).toEqual([]);
  });

  it("`2 bugs⏎` (a digit FIRST) picks no model: the digit only moved the highlight", () => {
    expect(actions(typeInto("2 bugs\r", guided(MODEL)).effects)).toEqual([]);
  });

  it("a sentence keeps the first letters this screen first read as shortcuts", () => {
    const chooser = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;
    const kept = (text: string, state: Parameters<typeof wizardAction>[2]) =>
      typeInto(text, state).effects.map((e) => (e as { text?: string }).text ?? `[${(e as { kind: string }).kind}]`).join("");
    for (const text of ["2 bugs to fix", "1 more thing", "12 tests fail", "List the files", "Show me", "LSP is broken"]) {
      expect(kept(text, chooser)).toBe(text);
    }
    expect(kept("Let me see", guided(0))).toBe("Let me see");
    expect(kept("2 bugs", guided(MODEL))).toBe("2 bugs");
    expect(kept("is this safe?", guided(INDEX))).toBe("is this safe?");
  });

  it("a shortcut that was used, moved past or cancelled is not typed later", () => {
    const chooser = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;
    const press = (state: Parameters<typeof wizardAction>[2], ch: string, key = {}) => wizardAction(ch, key, state, 2, 3, true).state;
    const entered = press(press(chooser, "2"), "", { return: true });
    const moved = press(press(chooser, "2"), "", { upArrow: true });
    const cancelled = press(press(chooser, "L"), "", { escape: true });
    expect([entered.mode, moved.modeSel, cancelled.pending]).toEqual(["guided", 0, undefined]);
    for (const state of [entered, moved, cancelled]) {
      expect(wizardAction("w", {}, state, 2, 3, true).effect).toEqual({ kind: "stray", text: "w" });
    }
  });

  it("`Let me see⏎` / `Show me⏎` on the chooser neither logs in nor closes setup", () => {
    const chooser = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;
    expect(actions(typeInto("Let me see\r", chooser).effects)).toEqual([]);
    expect(actions(typeInto("Show me\r", chooser).effects)).toEqual([]);
  });

  it("a space inside a sentence on the connectors step connects nothing", () => {
    expect(actions(typeInto("add gmail\r", guided(CONN)).effects)).toEqual([]);
  });

  it("the first arrow after typing only lifts the barrier; the next one moves", () => {
    const typed = typeInto("hi", guided(MODEL)).state;
    const lifted = wizardAction("", { downArrow: true }, typed, 2, 3, true);
    expect(lifted.state.typed).toBe(false);
    expect(lifted.state.modelSel).toBe(0);
    expect(wizardAction("", { downArrow: true }, lifted.state, 2, 3, true).state.modelSel).toBe(1);
  });

  it("Ctrl-C (Ink: `c` + ctrl) leaves setup like Esc and is never typed", () => {
    expect(wizardAction("c", { ctrl: true }, guided(MODEL), 2, 3).effect).toEqual({ kind: "skip" });
    expect(wizardAction("c", { ctrl: true }, { mode: "choose", modeSel: 0, step: 0, modelSel: 0 }, 2).effect).toEqual({ kind: "skip" });
    expect(wizardAction("a", { ctrl: true }, guided(MODEL), 2, 3).effect).toBeUndefined();
  });

  it("paste markers are not the user talking", () => {
    expect(wizardAction("[200~", {}, guided(0), 2, 3).effect).toBeUndefined();
  });

  it("a refused Enter and an armed letter are always explained on screen", () => {
    expect(wizardBarrierLine(typeInto("hi\r", guided(MODEL)).state)).toMatch(/Enter did nothing/);
    expect(wizardBarrierLine(typeInto("i", guided(INDEX)).state)).toMatch(/Enter runs \/init/);
    expect(wizardBarrierLine(guided(MODEL))).toBeUndefined();
  });
});

describe("wizardAction (pure step machine)", () => {
  it("Enter advances from welcome", () => {
    expect(wizardAction("", { return: true }, start, 2).state.step).toBe(1);
  });

  it("right arrow advances", () => {
    expect(wizardAction("", { rightArrow: true }, start, 2).state.step).toBe(1);
  });

  it("left arrow goes back, clamped at 0", () => {
    expect(wizardAction("", { leftArrow: true }, { step: 2, modelSel: 0 }, 2).state.step).toBe(1);
    expect(wizardAction("", { leftArrow: true }, start, 2).state.step).toBe(0);
  });

  it("Enter on the model step picks the selection and advances", () => {
    const r = wizardAction("", { return: true }, { step: MODEL, modelSel: 1 }, 2);
    expect(r.state.step).toBe(MODEL + 1);
    expect(r.effect).toEqual({ kind: "pickModel", index: 1 });
  });

  it("a digit on the model step only moves the highlight — Enter picks", () => {
    const r = wizardAction("2", {}, { step: MODEL, modelSel: 0 }, 2);
    expect(r.state.step).toBe(MODEL);
    expect(r.state.modelSel).toBe(1);
    expect(r.effect).toBeUndefined();
    const picked = wizardAction("", { return: true }, r.state, 2);
    expect(picked.effect).toEqual({ kind: "pickModel", index: 1 });
    expect(picked.state.step).toBe(MODEL + 1);
  });

  it("Backspace on the model step takes the digit back: Enter picks the model from before it", async () => {
    const models: readonly TuiModelOption[] = ["anthropic", "openai", "groq"].map((vendor) => ({ vendor, label: vendor, defaultModel: `${vendor}-1`, configured: true, via: "connect" }));
    const onPickModel = vi.fn();
    const { lastFrame, stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={models} onPickModel={onPickModel} onInit={() => {}} onFinish={() => {}} onQuickStart={() => {}} onSkip={() => {}} initialState={{ mode: "guided", step: MODEL, modelSel: 1 }} columns={100} />);
    const row = async (n: number) => vi.waitFor(() => expect(stripVTControlCharacters(lastFrame() ?? "")).toMatch(new RegExp(`▸ . ${n}\\. `, "u")));
    await row(2);
    for (const [key, shown] of [["3", 3], ["1", 1], ["\x7f", 3], ["\x7f", 2]] as const) {
      stdin.write(key);
      await row(shown);
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(onPickModel.mock.calls).toEqual([["openai"]]));
  });

  it("model-step arrows move the selection within bounds", () => {
    expect(wizardAction("", { downArrow: true }, { step: MODEL, modelSel: 0 }, 2).state.modelSel).toBe(1);
    expect(wizardAction("", { downArrow: true }, { step: MODEL, modelSel: 1 }, 2).state.modelSel).toBe(1);
  });

  it("'i' on the index step arms /init; Enter runs it and moves on", () => {
    const armed = wizardAction("i", {}, { step: INDEX, modelSel: 0 }, 2);
    expect(armed.state.step).toBe(INDEX);
    expect(armed.effect).toBeUndefined();
    const run = wizardAction("", { return: true }, armed.state, 2);
    expect(run.effect).toEqual({ kind: "init" });
    expect(run.state.step).toBe(INDEX + 1);
  });

  it("Enter on the last step finishes", () => {
    expect(wizardAction("", { return: true }, { step: LAST, modelSel: 0 }, 2).effect).toEqual({ kind: "finish" });
  });

  it("Esc exits setup from anywhere", () => {
    expect(wizardAction("", { escape: true }, start, 2).effect).toEqual({ kind: "skip" });
    expect(wizardAction("", { escape: true }, { step: MODEL, modelSel: 0 }, 2).effect).toEqual({ kind: "skip" });
  });

  it("'S' skips the CURRENT STEP only — it advances, never aborts the wizard", () => {
    // welcome → login
    // UPPERCASE. This screen replaces the composer, so a lowercase hotkey collides with ordinary
    // prose — measured: typing "what fi[l]es are in this fo[l]der?" on a real first run opened a
    // browser, because the `l` in "files" was the login key. The rendered hint has always said a
    // capital ("L log in"), so this asserts the contract the screen already printed.
    // `S` only ARMS; Enter confirms (a capital is the first letter of a sentence).
    const skip = (state: Parameters<typeof wizardAction>[2]) =>
      wizardAction("", { return: true }, wizardAction("S", {}, state, 2).state, 2);
    const fromWelcome = skip(start);
    expect(fromWelcome.effect).toBeUndefined();
    expect(fromWelcome.state.step).toBe(1);
    // login → model (the keyless user can still see every later step)
    const fromLogin = skip({ step: 1, modelSel: 0 });
    expect(fromLogin.effect).toBeUndefined();
    expect(fromLogin.state.step).toBe(2);
    // last step: skipping means finishing
    expect(skip({ step: LAST, modelSel: 0 }).effect).toEqual({ kind: "finish" });
  });
});

describe("wizardAction (choose path: quick vs guided)", () => {
  const choose = { mode: "choose", modeSel: 0, step: 0, modelSel: 0 } as const;

  it("Enter on the quick row (sel 0) emits quickStart when a provider is configured", () => {
    const r = wizardAction("", { return: true }, choose, 2, 0, true);
    expect(r.effect).toEqual({ kind: "quickStart" });
    expect(r.state.mode).toBe("quick");
  });

  it("with NO configured provider, the first option opens login instead of a doomed quick start", () => {
    const enter = wizardAction("", { return: true }, choose, 2, 0, false);
    expect(enter.effect).toEqual({ kind: "login" });
    expect(enter.state.mode).toBe("choose"); // stays on the chooser — progress is kept
    const one = wizardAction("1", {}, choose, 2, 0, false);
    expect(one.effect).toBeUndefined();
    expect(wizardAction("", { return: true }, one.state, 2, 0, false).effect).toEqual({ kind: "login" });
  });

  it("digits 1 and 2 only highlight their row; Enter starts quick setup or enters the guided path at welcome", () => {
    const one = wizardAction("1", {}, { ...choose, modeSel: 1 }, 2, 0, true);
    expect(one.effect).toBeUndefined();
    expect(wizardAction("", { return: true }, one.state, 2, 0, true).effect).toEqual({ kind: "quickStart" });
    const two = wizardAction("2", {}, choose, 2, 0, true);
    expect([two.effect, two.state.mode, two.state.modeSel]).toEqual([undefined, "choose", 1]);
    const guided = wizardAction("", { return: true }, two.state, 2, 0, true);
    expect(guided.effect).toBeUndefined();
    expect(guided.state.mode).toBe("guided");
    expect(guided.state.step).toBe(0);
  });

  it("↓ then Enter selects the guided path (sel 1) with no effect", () => {
    const moved = wizardAction("", { downArrow: true }, choose, 2);
    expect(moved.state.modeSel).toBe(1);
    const r = wizardAction("", { return: true }, moved.state, 2);
    expect(r.effect).toBeUndefined();
    expect(r.state.mode).toBe("guided");
  });

  it("'S' skips from the chooser too — and lowercase 's' is TEXT, not a command", () => {
    // UPPERCASE. This screen replaces the composer, so a lowercase hotkey collides with ordinary
    // prose — measured: typing "what fi[l]es are in this fo[l]der?" on a real first run opened a
    // browser, because the `l` in "files" was the login key. The rendered hint has always said a
    // capital ("L log in"), so this asserts the contract the screen already printed.
    const armed = wizardAction("S", {}, choose, 2);
    expect(armed.effect).toBeUndefined();
    expect(wizardAction("", { return: true }, armed.state, 2).effect).toEqual({ kind: "skip" });
    expect(wizardAction("s", {}, choose, 2).effect).toEqual({ kind: "stray", text: "s" });
  });

  it("← on the welcome step returns to the chooser", () => {
    const r = wizardAction("", { leftArrow: true }, { mode: "guided", step: 0, modelSel: 0 }, 2);
    expect(r.state.mode).toBe("choose");
  });
});

describe("wizardAction (connectors step)", () => {
  const at = { mode: "guided", step: CONN, modelSel: 0, connectorSel: 0 } as const;

  it("↑/↓ move the connector selection within bounds", () => {
    expect(wizardAction("", { downArrow: true }, at, 2, 3).state.connectorSel).toBe(1);
    expect(wizardAction("", { downArrow: true }, { ...at, connectorSel: 2 }, 2, 3).state.connectorSel).toBe(2);
    expect(wizardAction("", { upArrow: true }, { ...at, connectorSel: 0 }, 2, 3).state.connectorSel).toBe(0);
  });

  it("space emits addConnector for the highlighted row and stays on the step", () => {
    const r = wizardAction(" ", {}, { ...at, connectorSel: 1 }, 2, 3);
    expect(r.effect).toEqual({ kind: "addConnector", index: 1 });
    expect(r.state.step).toBe(CONN);
  });

  it("Enter advances past connectors (no add effect)", () => {
    const r = wizardAction("", { return: true }, at, 2, 3);
    expect(r.effect).toBeUndefined();
    expect(r.state.step).toBe(CONN + 1);
  });
});

describe("OnboardingWizard (render + keystrokes)", () => {
  const noop = {
    onPickModel: () => {},
    onInit: () => {},
    onFinish: () => {},
    onQuickStart: () => {},
    onSkip: () => {}
  };

  it("opens on the path chooser offering quick + complete setup and a login option", () => {
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("▌ omega");
    expect(frame).toContain("how do you want to start?");
    expect(frame).toContain("quick setup");
    expect(frame).toContain("complete setup");
    expect(frame).toContain("log in"); // the "do all setup" login affordance
  });

  // QA #19 — at 60 cols the one-line "▸ title — description" rows crowded the selection arrow.
  const ESC = String.fromCharCode(27);
  const stripAnsi = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");

  it("QA #19 — at 60 cols the choose screen stacks each description under its title", () => {
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} columns={60} />);
    const lines = stripAnsi(lastFrame() ?? "").split("\n");
    for (const line of lines) {
      expect(line.length, `line overflows 60 cols: ${JSON.stringify(line)}`).toBeLessThanOrEqual(60);
    }
    // The title row carries only the arrow + numbered title; the description gets its own indented line.
    const titleLine = lines.find((line) => line.includes("1. quick setup"));
    expect(titleLine).toBeDefined();
    expect(titleLine).not.toContain("jump straight into chat");
    expect(lines.some((line) => line.includes("use Anthropic · claude-opus-4-8 and jump"))).toBe(true);
    // The footer swaps to its compact variant (still surfacing the login affordance).
    expect(lines.some((line) => line.includes("L log in"))).toBe(true);
  });

  it("QA #19 — at 100 cols the choose screen keeps its one-line rows", () => {
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} columns={100} />);
    const lines = stripAnsi(lastFrame() ?? "").split("\n");
    const titleLine = lines.find((line) => line.includes("1. quick setup"));
    expect(titleLine).toBeDefined();
    expect(titleLine).toContain("jump straight into chat");
  });

  it("pressing 'L' on the chooser emits a login effect; lowercase 'l' is TEXT (Phase ONBOARD)", () => {
    // UPPERCASE. This screen replaces the composer, so a lowercase hotkey collides with ordinary
    // prose — measured: typing "what fi[l]es are in this fo[l]der?" on a real first run opened a
    // browser, because the `l` in "files" was the login key. The rendered hint has always said a
    // capital ("L log in"), so this asserts the contract the screen already printed.
    const r = wizardAction("L", {}, { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 }, 3, 0);
    expect(r.effect).toBeUndefined(); // armed…
    expect(wizardAction("", { return: true }, r.state, 3, 0).effect).toEqual({ kind: "login" }); // …Enter confirms
    // The regression this exists for: a lowercase l must never launch an OAuth flow.
    const typed = wizardAction("l", {}, { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 }, 3, 0);
    expect(typed.effect).toEqual({ kind: "stray", text: "l" });
  });

  it("with NO configured model the chooser never promises 'quick setup' — it offers 'connect a model'", () => {
    const keyless: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={keyless} {...noop} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("connect a model");
    expect(frame).toContain("look around first");
    expect(frame).not.toContain("quick setup");
    expect(frame).not.toContain("a configured model"); // the old placeholder lie
  });

  it("the quick row names the configured model and fires onQuickStart on Enter", async () => {
    const onQuickStart = vi.fn();
    const { stdin, lastFrame } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onQuickStart={onQuickStart} />
    );
    expect(lastFrame() ?? "").toContain("Anthropic"); // the configured model is surfaced on the quick row
    stdin.write("\r"); // choose quick (sel 0)
    await vi.waitFor(() => expect(onQuickStart).toHaveBeenCalled());
  });

  it("quick setup uses the provider and model its row names", async () => {
    const custom: readonly TuiModelOption[] = [
      { vendor: "alpha", label: "alpha", defaultModel: "zeta-large", configured: true, via: "local" },
      { vendor: "beta", label: "beta", defaultModel: "first-found", configured: true, via: "connect" },
    ];
    for (const [session, shown, vendor, modelId] of [
      [{}, "use beta · first-found", "beta", "first-found"],
      [{ model: "chosen-model", vendor: "beta" }, "use beta · chosen-model", "beta", "chosen-model"],
      [{ model: "zeta-large", vendor: "alpha" }, "use alpha · zeta-large", "alpha", "zeta-large"],
    ] as const) {
      const onQuickStart = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <OnboardingWizard theme={defaultTuiTheme} options={custom} {...noop} session={session} onQuickStart={onQuickStart} />
      );
      expect(lastFrame() ?? "").toContain(shown);
      stdin.write("\r");
      await vi.waitFor(() => expect(onQuickStart).toHaveBeenCalledWith({ option: expect.objectContaining({ vendor }), modelId }));
      unmount();
    }
  });

  it("starts the provider and model that were asked for, not the first in rank", async () => {
    const onQuickStart = vi.fn();
    const both: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "env" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env", asked: { provider: true, model: "gpt-4o" } }
    ];
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={both} {...noop} columns={110} onQuickStart={onQuickStart} />);
    expect(stripAnsi(lastFrame() ?? "")).toContain("1. quick setup  — use OpenAI · gpt-4o and jump straight into chat");
    stdin.write("\r");
    await vi.waitFor(() => expect(onQuickStart).toHaveBeenCalledWith({ option: expect.objectContaining({ vendor: "openai" }), modelId: "gpt-4o", asked: true }));
  });

  it("says what is missing and opens the sign-in when no provider here has the model asked for", async () => {
    const onQuickStart = vi.fn();
    const onLogin = vi.fn();
    const without: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "env" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none", asked: { provider: true, model: "gpt-4o" } }
    ];
    for (const columns of [60, 80, 110]) {
      const { stdin, lastFrame, unmount } = render(
        <OnboardingWizard theme={defaultTuiTheme} options={without} {...noop} columns={columns} asked={{ name: "openai/gpt-4o", model: true, unavailable: false }} onQuickStart={onQuickStart} onLogin={onLogin} />
      );
      const text = stripAnsi(lastFrame() ?? "").replace(/[│\s]+/gu, " ");
      expect(text).toContain("openai/gpt-4o needs OpenAI, and there is no key or sign-in for it here.");
      expect(text).toContain("1. connect a model");
      expect(text).toContain("2. use another model");
      onLogin.mockClear();
      stdin.write("\r");
      await vi.waitFor(() => expect(onLogin).toHaveBeenCalled());
      unmount();
    }
    expect(onQuickStart).not.toHaveBeenCalled();
  });

  it("a bracketed-pasted digit is text and cannot choose an onboarding path", async () => {
    const onLogin = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onLogin={onLogin} onStrayInput={onStrayInput} />);
    stdin.write("[200~"); stdin.write("2"); stdin.write("[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(onLogin).not.toHaveBeenCalled();
  });

  it("a paste after a shortcut key keeps the key in front of it", async () => {
    const onStrayInput = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onStrayInput={onStrayInput} />);
    stdin.write("L"); stdin.write("[200~"); stdin.write("ist the files"); stdin.write("[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("List the files"));
  });

  it("keeps a coalesced pasted digit inert when the closing marker shares its chunk", async () => {
    const onLogin = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onLogin={onLogin} onStrayInput={onStrayInput} />);
    stdin.write("[200~"); stdin.write("2[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(onLogin).not.toHaveBeenCalled();
  });

  it("Backspace and Delete edit the kept draft without choosing setup", async () => {
    const onQuickStart = vi.fn();
    const onStrayInput = vi.fn();
    const onStrayErase = vi.fn();
    const { stdin } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        {...noop}
        onQuickStart={onQuickStart}
        onStrayInput={onStrayInput}
        onStrayErase={onStrayErase}
      />
    );
    stdin.write("abc");
    stdin.write("\u007f");
    stdin.write("\u001b[3~");
    await vi.waitFor(() => expect(onStrayErase).toHaveBeenCalledTimes(2));
    stdin.write("\r");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("abc"));
    expect(onQuickStart).not.toHaveBeenCalled();
  });

  it.each([
    ["text and Backspaces", ["/hepl\u007f\u0008lp"]],
    ["Backspaces alone", ["/hepl", "\u007f\u007f", "lp"]],
    ["one letter at a time after the first ones", ["/h", "x\u007fe", "lp"]],
  ])("edits the line with keys that come in one read: %s", async (_name, writes) => {
    const onCommand = vi.fn();
    const { stdin } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onStrayInput={() => {}} onCommand={onCommand} />
    );
    for (const write of [...writes, "\r"]) stdin.write(write);
    await vi.waitFor(() => expect(onCommand).toHaveBeenCalledWith("/help"));
  });

  it.each([
    ["a letter that is a key of this screen", ["l\u007f"], "l"],
    ["text with a line break in it", ["ab\u007f\rcd"], "abcd"],
    ["a paste", ["\u001b[200~", "ab\u007fcd", "\u001b[201~"], "abcd"],
  ])("a Backspace character read together with %s erases nothing and chooses nothing", async (_name, writes, kept) => {
    const on = { login: vi.fn(), stray: vi.fn(), erase: vi.fn(), quickStart: vi.fn() };
    const { stdin } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onLogin={on.login} onStrayInput={on.stray} onStrayErase={on.erase} onQuickStart={on.quickStart} />
    );
    for (const write of writes) stdin.write(write);
    await vi.waitFor(() => expect(on.stray).toHaveBeenCalledWith(kept));
    stdin.write("\r");
    await vi.waitFor(() => expect(on.stray).toHaveBeenCalledTimes(2));
    expect(on.erase).not.toHaveBeenCalled();
    expect(on.login).not.toHaveBeenCalled();
    expect(on.quickStart).not.toHaveBeenCalled();
  });

  it("Enter sends the slash line as edited, never text the user erased", async () => {
    const onQuickStart = vi.fn();
    const onCommand = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        {...noop}
        onQuickStart={onQuickStart}
        onStrayInput={onStrayInput}
        onStrayErase={() => {}}
        onCommand={onCommand}
      />
    );
    stdin.write("/x");
    stdin.write("\u007f");
    stdin.write("\u007f");
    stdin.write("\r");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("\n"));
    expect(onCommand).not.toHaveBeenCalled();
    stdin.write("/hepl");
    stdin.write("\u007f");
    stdin.write("\u007f");
    stdin.write("lp");
    stdin.write("\r");
    await vi.waitFor(() => expect(onCommand).toHaveBeenCalledWith("/help"));
    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onQuickStart).not.toHaveBeenCalled();
  });

  it("guided path (press 2) reaches the welcome step with the indicator", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("2");
    stdin.write("\r"); // choose guided
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("welcome");
      expect(frame).toContain(`step 1/${WIZARD_STEP_COUNT}`);
      expect(frame).toContain("▰"); // S28: step progress uses bar segments (▰/▱), distinct from the ●/○ status dots
    });
  });

  it("FIX.1 — the gimmicky 'why' slideshow step is gone; login flows straight to model", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("2");
    stdin.write("\r"); // choose guided → welcome
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("welcome"); });
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("log in / add a provider");
      expect(f).not.toContain("what omega can do for you"); // the slideshow step was removed
    });
    stdin.write("\r"); // login → model DIRECTLY (configured option → Enter advances; no 'why' hop)
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("pick your model"); });
  });

  it("guided path advances to the model step", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("2");
    stdin.write("\r"); // choose guided → welcome
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("welcome"); });
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("log in / add a provider"); });
    stdin.write("\r"); // login → model (configured provider → Enter advances)
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain(`step ${MODEL + 1}/${WIZARD_STEP_COUNT}`);
      expect(frame).toContain("pick your model");
      expect(frame).toContain("Anthropic");
    });
  });

  it("FIX.1 — login step is ACTIONABLE: Enter logs in when no provider is configured (doesn't silently skip)", () => {
    const unconfigured: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    // welcome(0) → login(1). On the login step with NO provider configured, Enter emits a login effect (not advance).
    const atLogin = { mode: "guided" as const, step: 1, modelSel: 0 };
    const r = wizardAction("", { return: true }, atLogin, unconfigured.length, 0, unconfigured.some((o) => o.configured));
    expect(r.effect).toEqual({ kind: "login" });
    expect(r.state.step).toBe(1); // stayed on login (didn't skip past)
  });

  it("login step names model-vendor login vs org/account login (email-code / password)", async () => {
    const keyless: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={keyless} {...noop} />);
    stdin.write("2");
    stdin.write("\r");
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("welcome"); });
    stdin.write("\r");
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("log in / add a provider");
      expect(frame).toMatch(/connect a model/i);
      expect(frame).toContain("omega account login");
      expect(frame).toMatch(/email code/i);
    });
  });

  it("S then Enter closes setup from the chooser; S alone only asks", async () => {
    const onSkip = vi.fn();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onSkip={onSkip} />);
    stdin.write("S");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter closes setup"));
    expect(onSkip).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSkip).toHaveBeenCalled());
  });

  it("W1-11 — the guided footer names the honest esc behavior: close, and it won't auto-open again", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("2");
    stdin.write("\r"); // choose guided → welcome (the footer renders on every guided step)
    await vi.waitFor(() => {
      const frame = stripAnsi(lastFrame() ?? "");
      expect(frame).toContain("esc close — won't auto-open");
      expect(frame).not.toContain("esc exit setup"); // the old copy hid that the close now sticks
    });
  });

  it("renders the host's transient notice above the step, and fires onStepChange when the step moves", async () => {
    const onStepChange = vi.fn();
    const { stdin, lastFrame } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        {...noop}
        notice="No model connected yet — you can /login later."
        onStepChange={onStepChange}
      />
    );
    stdin.write("2");
    stdin.write("\r"); // choose guided → welcome (a mode change counts as a step change)
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toContain("No model connected yet — you can /login later.");
      expect(onStepChange).toHaveBeenCalled();
    });
    onStepChange.mockClear();
    stdin.write("\r"); // welcome → login: the host gets another chance to clear the note
    await vi.waitFor(() => expect(onStepChange).toHaveBeenCalled());
  });

  it("guided path reaches a connectors step listing Linear/LINE/SMS with honest auth hints, and space connects one", async () => {
    const onAddConnector = vi.fn();
    const { stdin, lastFrame } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} connectors={connectors} {...noop} onAddConnector={onAddConnector} />
    );
    stdin.write("2");
    stdin.write("\r"); // choose guided → welcome
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("welcome"); });
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("log in / add a provider"); });
    stdin.write("\r"); // login → model (configured provider → Enter advances; no 'why' hop)
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("pick your model"); });
    stdin.write("\r"); // model → connectors
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("connect your tools");
      expect(frame).toContain("Linear");
      expect(frame).toContain("LINE");
      expect(frame).toContain("SMS (Twilio)");
      // An oauth recipe needs an OAuth app the user registers (its setup note says so): never "logs in on use".
      expect(frame).toContain("needs an OAuth app");
      expect(frame).not.toContain("logs in on use");
      expect(frame).toContain("needs a key");
    });
    stdin.write(" "); // connect the highlighted (first) connector
    await vi.waitFor(() => expect(onAddConnector).toHaveBeenCalledWith("linear"));
  });

  it("BUG-006: Esc while 'L' login confirmation is pending cancels pending login ONLY instead of skipping wizard", () => {
    const base = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;
    const armed = wizardAction("L", {}, base, 3, 0);
    expect(armed.state.pending).toBe("login");
    const cancelled = wizardAction("", { escape: true }, armed.state, 3, 0);
    expect(cancelled.effect).toBeUndefined();
    expect(cancelled.state.pending).toBeUndefined();
    expect(cancelled.state.mode).toBe("choose");
  });

  it.each([24, 34])("connectors step keeps its chrome visible at %i terminal rows", (rows) => {
    const { lastFrame } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        connectors={manyConnectors}
        {...noop}
        rows={rows}
        initialState={{ mode: "guided", step: CONN, modelSel: 0, connectorSel: 0 }}
      />
    );
    const frame = stripAnsi(lastFrame() ?? "").trimEnd();
    expect(frame).toContain(`step ${CONN + 1}/${WIZARD_STEP_COUNT}`);
    expect(frame).toContain("connect your tools");
    expect(frame).toMatch(/▸ .*Connector 001/);
    expect(frame).toContain("1-");
    expect(frame).toContain("of 120");
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
  });

  it("moving to the last connector keeps it visible and windows out the first", async () => {
    const view = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        connectors={manyConnectors}
        {...noop}
        rows={24}
        initialState={{ mode: "guided", step: CONN, modelSel: 0, connectorSel: 0 }}
      />
    );
    for (let i = 1; i < manyConnectors.length; i += 1) {
      view.stdin.write("\u001b[B");
    }
    await vi.waitFor(() => {
      const frame = stripAnsi(view.lastFrame() ?? "").trimEnd();
      expect(frame).toContain(`step ${CONN + 1}/${WIZARD_STEP_COUNT}`);
      expect(frame).toContain("connect your tools");
      expect(frame).toMatch(/▸ .*Connector 120/);
      expect(frame).not.toContain("Connector 001");
      expect(frame).toContain("of 120");
      expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    });
  });

  it("the last step ticks the getting-started rows this chat has done", async () => {
    const { lastFrame } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} columns={60}
        readProgress={async () => ({ team: true })}
        initialState={{ mode: "guided", step: WIZARD_STEP_COUNT - 1, modelSel: 0, connectorSel: 0 }} />
    );
    await vi.waitFor(() => expect(stripAnsi(lastFrame() ?? "")).toContain("✓ Run work with a team — /delegate · /background"));
    expect(stripAnsi(lastFrame() ?? "")).toContain("○ Finish and review the unit — /review");
  });

  it("BUG-004: onboardingModelStepWindow keeps active cursor visible inside viewport height", () => {
    const winTop = onboardingModelStepWindow(30, 0, 30);
    expect(winTop.windowed).toBe(true);
    expect(winTop.start).toBe(0);
    expect(winTop.count).toBeGreaterThan(0);
    expect(winTop.count).toBeLessThan(30);
    const winMid = onboardingModelStepWindow(30, 18, 30);
    expect(winMid.start).toBeLessThanOrEqual(18);
    expect(winMid.start + winMid.count).toBeGreaterThan(18);
  });

  it("BUG-011: async Ollama probe arriving after mount does not hijack option 1 under cursor", async () => {
    const cold: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    const withOllama: readonly TuiModelOption[] = [
      ...cold,
      { vendor: "ollama", label: "Ollama (local)", defaultModel: "qwen3:8b", configured: true, via: "local" }
    ];
    const { lastFrame, rerender } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...noop} columns={100} />);
    expect(stripAnsi(lastFrame() ?? "")).toContain("1. connect a model");
    rerender(<OnboardingWizard theme={defaultTuiTheme} options={withOllama} {...noop} columns={100} />);
    await vi.waitFor(() => expect(stripAnsi(lastFrame() ?? "")).toContain("Ollama (local) (qwen3:8b) detected locally"));
    expect(stripAnsi(lastFrame() ?? "")).toContain("1. connect a model");
    expect(stripAnsi(lastFrame() ?? "")).not.toContain("1. quick setup");
  });

  it("BUG-019: at 80 cols the choose screen stacks descriptions cleanly without mid-word wrapping", () => {
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} columns={80} />);
    const lines = stripAnsi(lastFrame() ?? "").split("\n");
    const titleLine = lines.find((line) => line.includes("1. quick setup"));
    expect(titleLine).toBeDefined();
    expect(titleLine).not.toContain("jump straight into chat");
    expect(lines.some((line) => line.includes("use Anthropic · claude-opus-4-8 and jump"))).toBe(true);
  });

  it("opened with the chat, it lets an Enter pressed before it was on screen go and keeps early text", async () => {
    const onQuickStart = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onQuickStart={onQuickStart} onStrayInput={onStrayInput} openedItself />);
    stdin.write("\r");
    stdin.write("2");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(stripAnsi(lastFrame() ?? "")).toContain("how do you want to start?");
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 50));
    stdin.write("\r");
    await vi.waitFor(() => expect(stripAnsi(lastFrame() ?? "")).toContain("you were typing, so Enter did nothing"));
    expect(onQuickStart).not.toHaveBeenCalled();
  });

  it("opened with the chat, it takes an Enter once it has been on screen for a moment", async () => {
    const onQuickStart = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onQuickStart={onQuickStart} openedItself />);
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 300));
    stdin.write("\r");
    await vi.waitFor(() => expect(onQuickStart).toHaveBeenCalledTimes(1));
  });

});

describe("sign-ins of other tools on the start screen", () => {
  const cold: readonly TuiModelOption[] = [{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" }];
  const warm: readonly TuiModelOption[] = [{ ...cold[0]!, configured: true, via: "env" }];
  const handlers = () => ({ onPickModel: vi.fn(), onInit: vi.fn(), onFinish: vi.fn(), onQuickStart: vi.fn(), onSkip: vi.fn(), onLogin: vi.fn(), onStartWithLogin: vi.fn(), onStrayInput: vi.fn() });
  const logins = ["codex", "claude-code"] as const;
  const chooser = { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 } as const;
  const text = (frame: string | undefined): string => stripVTControlCharacters(frame ?? "");
  const readable = () => new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 100));

  it("stand below the two known rows, and Enter alone does what it did without them", async () => {
    for (const [options, first, called] of [[cold, "1. connect a model", "onLogin"], [warm, "1. quick setup", "onQuickStart"]] as const) {
      const on = handlers();
      const { stdin, lastFrame, unmount } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...on} foundLogins={logins} columns={100} />);
      expect(text(lastFrame())).toContain(`▸ ${first}`);
      expect(text(lastFrame())).toContain("found on this machine — used only if you pick it");
      expect(text(lastFrame())).toMatch(/3\. use your ChatGPT sign-in from Codex[^]*4\. use your Claude sign-in from Claude Code/);
      await readable();
      stdin.write("\r");
      await vi.waitFor(() => expect(on[called]).toHaveBeenCalledTimes(1));
      expect(on.onStartWithLogin).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("are used after the row's digit or an arrow, and Enter", async () => {
    for (const [keys, row, login] of [["3", "▸ 3. use your ChatGPT sign-in from Codex", "codex"], ["\u001b[B\u001b[B\u001b[B", "▸ 4. use your Claude sign-in from Claude Code", "claude-code"]] as const) {
      const on = handlers();
      const { stdin, lastFrame, unmount } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={logins} columns={80} />);
      await readable();
      for (const key of keys.match(/\u001b\[B|\d/gu) ?? []) {
        stdin.write(key);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      await vi.waitFor(() => expect(text(lastFrame())).toContain(row));
      stdin.write("\u001b[C"); // the right arrow is no yes to a sign-in
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(on.onStartWithLogin).not.toHaveBeenCalled();
      stdin.write("\r");
      await vi.waitFor(() => expect(on.onStartWithLogin).toHaveBeenCalledWith(login));
      expect(on.onStartWithLogin).toHaveBeenCalledTimes(1);
      expect(on.onLogin).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("start nothing with keys pressed before the row could be read", async () => {
    const on = handlers();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={logins} columns={100} />);
    stdin.write("3");
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 3."));
    stdin.write("\r");
    await readable();
    expect(on.onStartWithLogin).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(on.onStartWithLogin).toHaveBeenCalledWith("codex"));
  });

  it("wait for the provider list, and keep their place when it changes", () => {
    const on = handlers();
    const app = (options: readonly TuiModelOption[], found: readonly ("codex" | "claude-code" | "github-copilot")[]) =>
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...on} foundLogins={found} columns={100} />;
    const { lastFrame, rerender } = render(app([], ["claude-code"]));
    expect(text(lastFrame())).not.toContain("found on this machine");
    rerender(app(cold, ["claude-code"]));
    expect(text(lastFrame())).toContain("3. use your Claude sign-in");
    rerender(app(warm, ["codex", "claude-code"]));
    expect(text(lastFrame())).toMatch(/3\. use your Claude sign-in[^]*4\. use your ChatGPT sign-in/);
    const connected = render(app([{ ...cold[0]!, configured: true, via: "connect" }], ["codex"]));
    expect(text(connected.lastFrame())).not.toContain("found on this machine"); // it would replace the connected one
  });

  it("found while the screen is open go below, and an Enter meant for the old first row does not start with a new one", async () => {
    const on = handlers();
    const { stdin, lastFrame, rerender } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={[]} columns={100} />);
    await readable();
    rerender(<OnboardingWizard theme={defaultTuiTheme} options={warm} {...on} foundLogins={logins} columns={100} />);
    expect(text(lastFrame())).toMatch(/▸ 1\. quick setup[^]*3\. use your ChatGPT sign-in/);
    stdin.write("\r");
    await readable();
    expect(on.onQuickStart).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(on.onQuickStart).toHaveBeenCalledTimes(1));
    expect(on.onStartWithLogin).not.toHaveBeenCalled();
    expect(on.onLogin).not.toHaveBeenCalled();
  });

  it("are left by Backspace after their digit, in the screen itself", async () => {
    const calls = handlers();
    const { lastFrame, stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...calls} foundLogins={logins} initialState={chooser} columns={100} />);
    await readable();
    stdin.write("3");
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 3. use your"));
    stdin.write("\x7f");
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 1. connect a model"));
    stdin.write("\r");
    await vi.waitFor(() => expect(calls.onLogin).toHaveBeenCalledTimes(1));
    expect(calls.onStartWithLogin).not.toHaveBeenCalled();
  });
  it.each(["1", "3"])("hand on only what is left after `%s` and Backspace", async (digit) => {
    const calls = handlers();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...calls} foundLogins={logins} initialState={chooser} columns={100} />);
    await readable();
    for (const key of [digit, "\x7f", "a", "b", "c"]) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await vi.waitFor(() => expect(calls.onStrayInput.mock.calls.map(([sent]) => sent).join("")).toBe("abc"));
  });
  it("does not offer the offline echo as a model found on this machine", () => {
    const echo: TuiModelOption = { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" };
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={[...cold, echo]} {...handlers()} initialState={chooser} columns={100} />);
    expect(text(lastFrame())).toContain("how do you want to start?");
    expect(text(lastFrame())).not.toContain("detected locally");
  });
  it("are not highlighted when the screen opens again", () => {
    const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...handlers()} initialState={{ ...chooser, modeSel: 3 }} foundLogins={logins} columns={100} />);
    expect(text(lastFrame())).toContain("▸ 1. connect a model");
    const second = wizardAction("2", {}, { ...chooser, modeSel: 3 }, 1, 0, false, logins).state;
    const guide = wizardAction("", { return: true }, second, 1, 0, false, logins).state;
    expect(guide.mode).toBe("guided");
    // One of the two known rows, never a sign-in of another tool.
    expect(wizardAction("", { leftArrow: true }, guide, 1, 0, false, logins).state).toMatchObject({ mode: "choose", modeSel: 1 });
  });

  it("leave a message whole that begins with a row's digit, and start nothing with it, also after an arrow", () => {
    for (const typed of ["3 bugs to fix", "4 y", "33", "34", "32", "3L", "3S"]) {
      let state: Parameters<typeof wizardAction>[2] = { ...chooser };
      let message = "";
      for (const ch of typed) {
        const result = wizardAction(ch, {}, state, 1, 0, false, logins);
        state = result.state;
        if (result.effect?.kind === "stray") message += result.effect.text;
      }
      expect(message).toBe(typed);
      const enter = wizardAction("", { return: true }, state, 1, 0, false, logins);
      expect(enter).toMatchObject({ state: { mode: "choose", modeSel: 0, refusedEnter: true } });
      expect(enter.effect).toBeUndefined();
      // The first arrow only gives the keys back; the Enter after it does what the first row says.
      const arrow = wizardAction("", { upArrow: true }, enter.state, 1, 0, false, logins);
      expect(wizardAction("", { return: true }, arrow.state, 1, 0, false, logins).effect).toEqual({ kind: "login" });
    }
  });

  it("lose the highlight when Backspace takes the digit back, and are not started by Escape", () => {
    const digit = wizardAction("4", {}, { ...chooser }, 1, 0, false, logins);
    expect(digit.state.modeSel).toBe(3);
    for (const key of [{ backspace: true }, { delete: true }]) {
      const back = wizardAction("", key, digit.state, 1, 0, false, logins).state;
      expect(back.modeSel).toBe(0);
      expect(wizardAction("", { return: true }, back, 1, 0, false, logins).effect).toEqual({ kind: "login" });
    }
    expect(wizardAction("", { escape: true }, digit.state, 1, 0, false, logins).effect).toEqual({ kind: "skip" });
  });

  it("start nothing with a digit in the middle of a paste, and none is highlighted after it", async () => {
    const on = handlers();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={logins} columns={100} />);
    await readable();
    stdin.write("3"); // typed first: it belongs to the text that is pasted behind it
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 3."));
    for (const chunk of ["\u001b[200~fix ", "4", " bugs", "\u001b[201~"]) {
      stdin.write(chunk);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(on.onStrayInput.mock.calls.map(([part]) => part as string).join("")).toBe("3fix 4 bugs");
    expect(text(lastFrame())).toContain("▸ 1. connect a model");
    stdin.write("\r");
    await readable();
    expect(on.onStartWithLogin).not.toHaveBeenCalled();
    expect(on.onLogin).not.toHaveBeenCalled();
  });

  it("stay the same row between its digit and Enter when another one is found", async () => {
    const on = handlers();
    const screen = (found: readonly ("codex" | "claude-code")[]) => <OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={found} columns={100} />;
    const { stdin, lastFrame, rerender } = render(screen(["claude-code"]));
    await readable();
    stdin.write("3");
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 3. use your Claude sign-in"));
    rerender(screen(["codex", "claude-code"]));
    expect(text(lastFrame())).toMatch(/▸ 3\. use your Claude sign-in[^]*4\. use your ChatGPT sign-in/);
    stdin.write("\r");
    await vi.waitFor(() => expect(on.onStartWithLogin).toHaveBeenCalledWith("claude-code"));
  });

  it("are not started while text waits in the message box, whatever arrows were pressed", async () => {
    const on = handlers();
    let message = "";
    on.onStrayInput.mockImplementation((part: string) => { message += part; });
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...on} foundLogins={logins} messageWaits={() => message.trim().length > 0} columns={100} />);
    await readable();
    for (const key of [..."3 bugs", "\r", "\u001b[A", "\u001b[B", "\u001b[B"]) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await vi.waitFor(() => expect(text(lastFrame())).toContain("▸ 3. use your ChatGPT sign-in from Codex"));
    await readable();
    stdin.write("\r");
    await vi.waitFor(() => expect(text(lastFrame())).toContain("your text waits in the message box"));
    expect(on.onStartWithLogin).not.toHaveBeenCalled();
    message = "";
    stdin.write("\r");
    await vi.waitFor(() => expect(on.onStartWithLogin).toHaveBeenCalledWith("codex"));
  });

  it("a text that may hold a key is left out, the screen says so, and an arrow leads back to the rows", () => {
    const key = "x1".repeat(12);
    const heard = wizardAction(key, {}, { ...chooser }, 1, 0, false, logins);
    expect(heard.effect).toBeUndefined();
    expect(JSON.stringify(heard.state)).not.toContain(key);
    expect(wizardBarrierLine(heard.state)).toContain("that text is not kept, because it may hold an API key");
    expect(wizardAction("", { return: true }, heard.state, 1, 0, false, logins).effect).toBeUndefined();
    const arrow = wizardAction("", { downArrow: true }, heard.state, 1, 0, false, logins);
    expect(wizardBarrierLine(arrow.state)).toBeUndefined();
    expect(arrow.state.modeSel).toBe(0);
  });

  it("fit 24 rows at 60 and 80 columns", () => {
    for (const columns of [60, 80]) {
      const { lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={cold} {...handlers()} foundLogins={["codex", "claude-code", "github-copilot"]} columns={columns} />);
      const lines = text(lastFrame()).split("\n");
      expect(lines.length).toBeLessThanOrEqual(20);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(columns);
      expect(lines.join("\n")).toContain("5. use your GitHub Copilot sign-in from your editor");
    }
  });
});
