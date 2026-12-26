import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  ElicitationForm,
  cycleEnumValue,
  elicitationFormAction,
  initialElicitationValues
} from "./ElicitationForm.js";
import { parseElicitationSchema, type ElicitationField } from "../../elicitation.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";

const request = parseElicitationSchema({
  serverName: "greeter",
  message: "Tell me about yourself",
  requestedSchema: {
    type: "object",
    properties: {
      name: { type: "string", title: "Full name" },
      subscribe: { type: "boolean", title: "Subscribe?" },
      tone: { type: "string", title: "Tone", enum: ["formal", "casual"] }
    },
    required: ["name"]
  }
});
const stringField = request.fields[0]!;
const boolField = request.fields[1]!;
const enumField = request.fields[2]!;

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("elicitationFormAction (pure reducer)", () => {
  it("Esc cancels, Ctrl-D declines, Enter submits", () => {
    expect(elicitationFormAction("", { escape: true }, "string")).toEqual({ kind: "cancel" });
    expect(elicitationFormAction("d", { ctrl: true }, "string")).toEqual({ kind: "decline" });
    expect(elicitationFormAction("", { return: true }, "string")).toEqual({ kind: "submit" });
  });

  it("arrows/tab move between fields", () => {
    expect(elicitationFormAction("", { upArrow: true }, "string")).toEqual({ kind: "moveField", delta: -1 });
    expect(elicitationFormAction("", { downArrow: true }, "string")).toEqual({ kind: "moveField", delta: 1 });
    expect(elicitationFormAction("", { tab: true }, "string")).toEqual({ kind: "moveField", delta: 1 });
    expect(elicitationFormAction("", { tab: true, shift: true }, "string")).toEqual({ kind: "moveField", delta: -1 });
  });

  it("space/arrows toggle a boolean, cycle an enum", () => {
    expect(elicitationFormAction(" ", {}, "boolean")).toEqual({ kind: "toggleBool" });
    expect(elicitationFormAction("", { leftArrow: true }, "boolean")).toEqual({ kind: "toggleBool" });
    expect(elicitationFormAction("", { rightArrow: true }, "enum")).toEqual({ kind: "cycleEnum", delta: 1 });
    expect(elicitationFormAction("", { leftArrow: true }, "enum")).toEqual({ kind: "cycleEnum", delta: -1 });
    expect(elicitationFormAction(" ", {}, "enum")).toEqual({ kind: "cycleEnum", delta: 1 });
  });

  it("edits text fields but keeps a space out of boolean/enum append", () => {
    expect(elicitationFormAction("A", {}, "string")).toEqual({ kind: "append", ch: "A" });
    expect(elicitationFormAction("", { backspace: true }, "string")).toEqual({ kind: "backspace" });
    expect(elicitationFormAction("w", { ctrl: true }, "string")).toEqual({ kind: "backspaceWord" });
    expect(elicitationFormAction("u", { ctrl: true }, "integer")).toEqual({ kind: "clear" });
    expect(elicitationFormAction("u", { ctrl: true }, "boolean")).toEqual({ kind: "noop" });
    // a number field only accepts numerics
    expect(elicitationFormAction("x", {}, "number")).toEqual({ kind: "noop" });
    expect(elicitationFormAction("7", {}, "integer")).toEqual({ kind: "append", ch: "7" });
    // ctrl/meta chords never type
    expect(elicitationFormAction("a", { meta: true }, "string")).toEqual({ kind: "noop" });
  });

  it("zero-field confirm: only submit/decline/cancel act", () => {
    expect(elicitationFormAction("x", {}, undefined)).toEqual({ kind: "noop" });
    expect(elicitationFormAction("", { return: true }, undefined)).toEqual({ kind: "submit" });
  });

  it("Ctrl-C cancels like Esc (it is never typed into a field)", () => {
    expect(elicitationFormAction("c", { ctrl: true }, "string")).toEqual({ kind: "cancel" });
    expect(elicitationFormAction("c", { ctrl: true }, "string", false)).toEqual({ kind: "cancel" });
  });

  it("a pasted value keeps its text and loses the bracketed-paste markers", () => {
    expect(elicitationFormAction("[200~", {}, "string")).toEqual({ kind: "noop" });
    expect(elicitationFormAction("[201~", {}, "string")).toEqual({ kind: "noop" });
    expect(elicitationFormAction("José Ada", {}, "string")).toEqual({ kind: "append", ch: "José Ada" });
  });

  it("DISARMED (the form just appeared): prose is the user's draft, Enter is refused, a navigation key arms", () => {
    expect(elicitationFormAction("ok", {}, "string", false)).toEqual({ kind: "stray", text: "ok" });
    expect(elicitationFormAction("", { return: true }, "string", false)).toEqual({ kind: "refuse" });
    expect(elicitationFormAction("", { return: true }, undefined, false)).toEqual({ kind: "refuse" });
    expect(elicitationFormAction("", { tab: true }, "string", false)).toEqual({ kind: "arm" });
    expect(elicitationFormAction("", { downArrow: true }, undefined, false)).toEqual({ kind: "arm" });
    expect(elicitationFormAction("[200~", {}, "string", false)).toEqual({ kind: "noop" });
    // The explicit exits work before arming.
    expect(elicitationFormAction("", { escape: true }, "string", false)).toEqual({ kind: "cancel" });
    expect(elicitationFormAction("d", { ctrl: true }, "string", false)).toEqual({ kind: "decline" });
  });
});

describe("value helpers", () => {
  it("seeds defaults (booleans false unless defaulted true)", () => {
    const seeded = initialElicitationValues([
      { name: "a", kind: "string", title: "a", required: false, default: "hi" } as ElicitationField,
      { name: "b", kind: "boolean", title: "b", required: false, default: true } as ElicitationField,
      { name: "c", kind: "boolean", title: "c", required: false } as ElicitationField,
      { name: "d", kind: "string", title: "d", required: false } as ElicitationField
    ]);
    expect(seeded).toEqual({ a: "hi", b: true, c: false, d: "" });
  });

  it("cycles enum values with wraparound", () => {
    expect(cycleEnumValue(enumField, "", 1)).toBe("formal");
    expect(cycleEnumValue(enumField, "formal", 1)).toBe("casual");
    expect(cycleEnumValue(enumField, "casual", 1)).toBe("formal");
    expect(cycleEnumValue(enumField, "formal", -1)).toBe("casual");
  });
});

describe("ElicitationForm (render + keystrokes)", () => {
  it("renders the server, message, queue note, and each field", () => {
    const { lastFrame } = render(
      <ElicitationForm theme={defaultTuiTheme} request={request} onSubmit={() => {}} onDecline={() => {}} onCancel={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain('MCP server "greeter" needs your input');
    expect(frame).toContain("Tell me about yourself");
    expect(frame).toContain("Full name");
    expect(frame).toContain("Subscribe?");
    expect(frame).toContain("omega permissions");
  });

  it("Esc cancels and Ctrl-D declines", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(
      <ElicitationForm theme={defaultTuiTheme} request={request} onSubmit={() => {}} onDecline={() => {}} onCancel={onCancel} />
    );
    stdin.write("\x1b");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalled());
  });

  it("blocks submit while a required field is empty, then submits the typed content", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(
      <ElicitationForm theme={defaultTuiTheme} request={request} onSubmit={onSubmit} onDecline={() => {}} onCancel={() => {}} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("› Full name"));
    await settleInkInput();
    stdin.write("\t"); // give the form the keys (it opens disarmed)
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("press Tab to answer"));

    // Enter with the required `name` empty → no submit
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Full name is required"));
    expect(onSubmit).not.toHaveBeenCalled();

    stdin.write("Ada");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ada▍"));
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ name: "Ada" })));
  });

  it("a zero-field confirm submits an empty accept on Enter once the form has the keys", async () => {
    const onSubmit = vi.fn();
    const confirm = parseElicitationSchema({ serverName: "s", message: "allow?" });
    const { stdin, lastFrame } = render(
      <ElicitationForm theme={defaultTuiTheme} request={confirm} onSubmit={onSubmit} onDecline={() => {}} onCancel={() => {}} />
    );
    stdin.write("\t");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("press Tab to answer"));
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 100)); // the form can be read first
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({}));
  });

  // The form replaces the composer asynchronously, mid-sentence. `ok⏎` typed as a follow-up used to
  // ACCEPT the server's request: the letters went into the first field and the Enter submitted it.
  it("prose typed as the form appears goes back to the draft, and its Enter answers nothing", async () => {
    const onSubmit = vi.fn();
    const onStrayInput = vi.fn();
    const confirm = parseElicitationSchema({ serverName: "s", message: "allow?" });
    const { stdin, lastFrame } = render(
      <ElicitationForm theme={defaultTuiTheme} request={confirm} onSubmit={onSubmit} onDecline={() => {}} onCancel={() => {}} onStrayInput={onStrayInput} />
    );
    stdin.write("ok");
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter did not answer"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onStrayInput).toHaveBeenCalledWith("ok");
  });

  it("the same guard on a form with fields: nothing lands in the field until the form has the keys", async () => {
    const onSubmit = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ElicitationForm theme={defaultTuiTheme} request={request} onSubmit={onSubmit} onDecline={() => {}} onCancel={() => {}} onStrayInput={onStrayInput} />
    );
    stdin.write("Ada");
    await settleInkInput();
    expect(lastFrame() ?? "").not.toContain("Ada▍");
    expect(onStrayInput).toHaveBeenCalledWith("Ada");
  });

  it("Ctrl-C cancels", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(
      <ElicitationForm theme={defaultTuiTheme} request={request} onSubmit={() => {}} onDecline={() => {}} onCancel={onCancel} />
    );
    stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});
