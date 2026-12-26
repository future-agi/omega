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

describe("the steps do not eat typed prose", () => {
  // Audit follow-up: one step handed stray text back, but the
  // step machine's fallthrough was `return { state }` — every letter of a typed question vanished.
  it("hands printable text back on every guided step instead of swallowing it", () => {
    for (let step = 0; step < WIZARD_STEP_COUNT; step += 1) {
      const state = { step, modelSel: 0, connectorSel: 0 } as const;
      const result = wizardAction("w", {}, state, 2, 3);
      expect(result.effect, `step ${WIZARD_STEPS[step]}`).toEqual({ kind: "stray", text: "w" });
      expect(result.state.step, `step ${WIZARD_STEPS[step]} must not advance on text`).toBe(step);
    }
  });

  it("still owns its per-step keys — model-step digits, connectors space, index i are not text", () => {
    const digit = wizardAction("2", {}, { step: MODEL, modelSel: 0, connectorSel: 0 }, 2, 3);
    expect(digit.effect).toBeUndefined();
    expect(digit.state.modelSel).toBe(1);
    expect(wizardAction(" ", {}, { step: CONN, modelSel: 0, connectorSel: 0 }, 2, 3).effect)
      .toEqual({ kind: "addConnector", index: 0 });
    const index = wizardAction("i", {}, { step: INDEX, modelSel: 0, connectorSel: 0 }, 2, 3);
    expect(index.effect).toBeUndefined();
    expect(index.state.pending).toBe("init");
    // …but the same digit on a step that does not own it IS text.
    expect(wizardAction("1", {}, { step: 0, modelSel: 0, connectorSel: 0 }, 2, 3).effect)
      .toEqual({ kind: "stray", text: "1" });
  });

  it("does not hand back control bytes as if they were typing", () => {
    expect(wizardAction("", {}, { step: 0, modelSel: 0, connectorSel: 0 }, 2, 3).effect).toBeUndefined();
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
  const guided = (step: number) => ({ step, modelSel: 0, connectorSel: 0 }) as const;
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
    expect(wizardAction("c", { ctrl: true }, { step: 0, modelSel: 0 }, 2).effect).toEqual({ kind: "skip" });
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

describe("wizardAction (connectors step)", () => {
  const at = { step: CONN, modelSel: 0, connectorSel: 0 } as const;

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
    onSkip: () => {}
  };

  // QA #19 — at 60 cols the one-line "▸ title — description" rows crowded the selection arrow.
  const ESC = String.fromCharCode(27);
  const stripAnsi = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");

  it("pressing 'L' emits a login effect; lowercase 'l' is TEXT (Phase ONBOARD)", () => {
    // UPPERCASE. This screen replaces the composer, so a lowercase hotkey collides with ordinary
    // prose — measured: typing "what fi[l]es are in this fo[l]der?" on a real first run opened a
    // browser, because the `l` in "files" was the login key. The rendered hint has always said a
    // capital ("L log in"), so this asserts the contract the screen already printed.
    const r = wizardAction("L", {}, { step: 0, modelSel: 0, connectorSel: 0 }, 3, 0);
    expect(r.effect).toBeUndefined(); // armed…
    expect(wizardAction("", { return: true }, r.state, 3, 0).effect).toEqual({ kind: "login" }); // …Enter confirms
    // The regression this exists for: a lowercase l must never launch an OAuth flow.
    const typed = wizardAction("l", {}, { step: 0, modelSel: 0, connectorSel: 0 }, 3, 0);
    expect(typed.effect).toEqual({ kind: "stray", text: "l" });
  });

  it("a bracketed-pasted digit is text and cannot choose an onboarding path", async () => {
    const onLogin = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onLogin={onLogin} onStrayInput={onStrayInput} />);
    stdin.write("[200~"); stdin.write("2"); stdin.write("[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(onLogin).not.toHaveBeenCalled();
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
    const onStepChange = vi.fn();
    const onStrayInput = vi.fn();
    const onStrayErase = vi.fn();
    const { stdin } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        {...noop}
        onStepChange={onStepChange}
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
    expect(onStepChange).not.toHaveBeenCalled();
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
    const on = { login: vi.fn(), stray: vi.fn(), erase: vi.fn(), next: vi.fn() };
    const { stdin } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onLogin={on.login} onStrayInput={on.stray} onStrayErase={on.erase} onStepChange={on.next} />
    );
    for (const write of writes) stdin.write(write);
    await vi.waitFor(() => expect(on.stray).toHaveBeenCalledWith(kept));
    stdin.write("\r");
    await vi.waitFor(() => expect(on.stray).toHaveBeenCalledTimes(2));
    expect(on.erase).not.toHaveBeenCalled();
    expect(on.login).not.toHaveBeenCalled();
    expect(on.next).not.toHaveBeenCalled();
  });

  it("Enter sends the slash line as edited, never text the user erased", async () => {
    const onStepChange = vi.fn();
    const onCommand = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        {...noop}
        onStepChange={onStepChange}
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
    expect(onStepChange).not.toHaveBeenCalled();
  });

  it("opens at its first step with the indicator, and asks no question before it", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("welcome");
      expect(frame).toContain(`step 1/${WIZARD_STEP_COUNT}`);
      expect(frame).not.toMatch(/how do you want to start|quick setup|complete setup/u);
      expect(frame).toContain("▰"); // S28: step progress uses bar segments (▰/▱), distinct from the ●/○ status dots
    });
  });

  it("FIX.1 — the gimmicky 'why' slideshow step is gone; login flows straight to model", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("is connected");
      expect(f).not.toContain("what omega can do for you"); // the slideshow step was removed
    });
    stdin.write("\r"); // login → model DIRECTLY (configured option → Enter advances; no 'why' hop)
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("Choose a model"); });
  });

  it("guided path advances to the model step", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("is connected"); });
    stdin.write("\r"); // login → model (configured provider → Enter advances)
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain(`step ${MODEL + 1}/${WIZARD_STEP_COUNT}`);
      expect(frame).toContain("Choose a model");
      expect(frame).toContain("Anthropic");
    });
  });

  it("FIX.1 — login step is ACTIONABLE: Enter logs in when no provider is configured (doesn't silently skip)", () => {
    const unconfigured: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    // welcome(0) → login(1). On the login step with NO provider configured, Enter emits a login effect (not advance).
    const atLogin = { step: 1, modelSel: 0 };
    const r = wizardAction("", { return: true }, atLogin, unconfigured.length, 0, unconfigured.some((o) => o.configured));
    expect(r.effect).toEqual({ kind: "login" });
    expect(r.state.step).toBe(1); // stayed on login (didn't skip past)
  });

  it("the sign-in step is left with Down and Enter, without a letter", async () => {
    const keyless: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }
    ];
    const onLogin = vi.fn();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={keyless} {...noop} onLogin={onLogin} />);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Connect a model"));
    expect(lastFrame() ?? "").not.toMatch(/OAuth|account login|S skip/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Skip this step"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`step ${MODEL + 1}/${WIZARD_STEP_COUNT}`));
    expect(onLogin).toHaveBeenCalledOnce();
  });

  it("the model step lists what is connected, and can connect another company or be left", async () => {
    const many: readonly TuiModelOption[] = [
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
      { vendor: "groq", label: "Groq", defaultModel: "x", configured: false, via: "none" }
    ];
    const onLogin = vi.fn();
    const onPickModel = vi.fn();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={many} {...noop} onPickModel={onPickModel} onLogin={onLogin} initialState={{ step: MODEL, modelSel: 0 }} />);
    expect(lastFrame() ?? "").toContain("❯ Anthropic");
    expect(lastFrame() ?? "").not.toContain("Groq");
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
    expect(lastFrame() ?? "").toContain(`step ${MODEL + 1}/${WIZARD_STEP_COUNT}`); // the tour waits here
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Skip this step"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`step ${MODEL + 2}/${WIZARD_STEP_COUNT}`));
    expect(onPickModel).not.toHaveBeenCalled();
  });

  it("W1-11 — the guided footer is one hint: Enter goes on, Esc closes setup", async () => {
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} />);
    await vi.waitFor(() => {
      const frame = stripAnsi(lastFrame() ?? "");
      expect(frame).toContain("Enter goes on · Esc closes setup");
      expect(frame).not.toContain("S skip"); // what can be skipped has a line for it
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
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toContain("No model connected yet — you can /login later.");
    });
    expect(onStepChange).not.toHaveBeenCalled();
    stdin.write("\r"); // welcome → login: the host gets another chance to clear the note
    await vi.waitFor(() => expect(onStepChange).toHaveBeenCalled());
  });

  it("guided path reaches a connectors step listing Linear/LINE/SMS with honest auth hints, and space connects one", async () => {
    const onAddConnector = vi.fn();
    const { stdin, lastFrame } = render(
      <OnboardingWizard theme={defaultTuiTheme} options={options} connectors={connectors} {...noop} onAddConnector={onAddConnector} />
    );
    stdin.write("\r"); // welcome → login
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("is connected"); });
    stdin.write("\r"); // login → model (configured provider → Enter advances; no 'why' hop)
    await vi.waitFor(() => { expect(lastFrame() ?? "").toContain("Choose a model"); });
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
    const base = { step: 0, modelSel: 0, connectorSel: 0 } as const;
    const armed = wizardAction("L", {}, base, 3, 0);
    expect(armed.state.pending).toBe("login");
    const cancelled = wizardAction("", { escape: true }, armed.state, 3, 0);
    expect(cancelled.effect).toBeUndefined();
    expect(cancelled.state.pending).toBeUndefined();
  });

  it.each([24, 34])("connectors step keeps its chrome visible at %i terminal rows", (rows) => {
    const { lastFrame } = render(
      <OnboardingWizard
        theme={defaultTuiTheme}
        options={options}
        connectors={manyConnectors}
        {...noop}
        rows={rows}
        initialState={{ step: CONN, modelSel: 0, connectorSel: 0 }}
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
        initialState={{ step: CONN, modelSel: 0, connectorSel: 0 }}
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

  it("opened with the chat, it lets an Enter pressed before it was on screen go and keeps early text", async () => {
    const onStepChange = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onStepChange={onStepChange} onStrayInput={onStrayInput} openedItself />);
    stdin.write("\r");
    stdin.write("2");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(stripAnsi(lastFrame() ?? "")).toContain("step 1/");
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 50));
    stdin.write("\r");
    await vi.waitFor(() => expect(stripAnsi(lastFrame() ?? "")).toContain("you were typing, so Enter did nothing"));
    expect(onStepChange).not.toHaveBeenCalled();
  });

  it("opened with the chat, it takes an Enter once it has been on screen for a moment", async () => {
    const onStepChange = vi.fn();
    const { stdin } = render(<OnboardingWizard theme={defaultTuiTheme} options={options} {...noop} onStepChange={onStepChange} openedItself />);
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 50));
    stdin.write("\r");
    await vi.waitFor(() => expect(onStepChange).toHaveBeenCalledTimes(1));
  });
});

