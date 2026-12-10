// The run input says when it is not valid JSON: a sentence typed into a JSON box is named at the box with an example,
// Run says the same instead of sending, and Message or Form takes the sentence when the entry takes text. Node hook/event
// tests with the package's ActionHost (as home/AgentCard-draft.test.tsx and app/read-lifetime.test.tsx), no simulated
// DOM: the real Composer and InputPanel callbacks run unchanged.
import { readFileSync } from "node:fs";
import { Children, isValidElement, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelProps } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { Composer } from "./Composer.js";
import type { InputSchema } from "./composer-shape.js";
import { InputPanel } from "./InputPanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const h = vi.hoisted(() => ({ schema: null as InputSchema | null }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: { input: h.schema === null ? null : { schema: h.schema } } }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: ReactNode }) => <section>{children}</section> }));

const manifest = JSON.parse(readFileSync(new URL("../../../studio/samples/support-desk/omega.studio.json", import.meta.url), "utf8"));
const schemaOf = (id: string): InputSchema => manifest.entries.find((entry: { id: string }) => entry.id === id).inputSchema;
/** A form whose one required field is text (the others optional): a sentence alone is a whole input. */
const topicSchema: InputSchema = {
  type: "object", required: ["topic"],
  properties: { topic: { type: "string", title: "Topic" }, depth: { type: "integer", title: "Depth" } }
};

type NodeProps = {
  children?: ReactNode; role?: string; value?: unknown; "data-field"?: string; "data-mode"?: string;
  "aria-invalid"?: boolean; "aria-describedby"?: string;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLFormElement>) => void;
};
let host: ActionHost | undefined;
let serial = 0;

function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<NodeProps>(child) ? [child, ...nodes(child.props.children)] : []);
}
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<NodeProps> | undefined;
const words = (id: string) => one(id)?.props.children;
const mode = () => one("input-editor")!.props["data-mode"];
const field = (path: string) => nodes(host!.tree).find((node) => node.props["data-field"] === path)!;
function submit() { one("input-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render(); }
function press(key: string, meta = false) {
  const event = {
    key, metaKey: meta, ctrlKey: false, shiftKey: false, altKey: false, nativeEvent: { isComposing: false, keyCode: 13 },
    target: { matches: (selector: string) => selector === "textarea" }, preventDefault: vi.fn()
  };
  one("input-editor")!.props.onKeyDown!(event as unknown as KeyboardEvent<HTMLFormElement>);
  host!.render();
}
/** The message box as drawn: its words live in the box (useMessageBox), put there when it is drawn. */
function messageBox(): { value: string } {
  const textarea = one("composer-message") as unknown as { ref: (element: { value: string } | null) => void };
  const element = { value: "" };
  textarea.ref(element);
  return element;
}

function composer(schema: InputSchema | null, lastInput?: unknown) {
  const onSend = vi.fn();
  const entryId = `json-input-${++serial}`;
  host?.unmount();
  host = new ActionHost(() => <Composer entryId={entryId} agent="Support" schema={schema} lastInput={lastInput} phase={{ kind: "idle" }}
    onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
  return onSend;
}
function panel(schema: InputSchema | null) {
  h.schema = schema;
  const onRun = vi.fn();
  const props: PanelProps = { selection: { kind: "input" }, entryId: `json-panel-${++serial}`, graph: undefined, runId: undefined,
    run: undefined, stepIndex: undefined, tab: undefined, selectTab: vi.fn(), readOnly: false, onRun, runNote: undefined, close: vi.fn() };
  host?.unmount();
  host = new ActionHost(() => <InputPanel {...props} />);
  return onRun;
}

beforeEach(() => { vi.stubGlobal("document", { activeElement: null, getElementById: () => null }); });
afterEach(() => { host?.unmount(); host = undefined; h.schema = null; vi.unstubAllGlobals(); });

describe("a sentence typed where the run input's JSON goes", () => {
  it("bare sentence in a JSON box: named at the box with an example", () => {
    // An agent that says nothing about its input: the JSON box starts from the last input it was given, one question.
    composer(null, { question: "When do you open?" });
    expect(mode()).toBe("raw");
    // Writing JSON never flickers a problem, even before it parses.
    for (const partial of ['{"question": ', "[", "tr", "-", "4"]) {
      change(host!, "run-input", partial);
      expect(one("input-json-hint"), partial).toBeUndefined();
      expect(one("run-input")!.props["aria-invalid"], partial).toBe(false);
    }
    change(host!, "run-input", "Are you open on Sunday?");
    expect(words("input-json-hint"))
      .toBe('This is plain text, not JSON: put it in double quotes under a field name, for example {"question": "Are you open on Sunday?"}');
    // Said once, at the box, before anything is pressed: not an alert, and nothing to send yet.
    expect(one("input-problem")).toBeUndefined();
    expect(one("input-json-hint")!.props.role).toBeUndefined();
    expect(one("run-input")!.props["aria-invalid"]).toBe(true);
    expect(one("run-input")!.props["aria-describedby"]).toBe("composer-json-hint");
    // A long sentence is shown by its first words, cut at a word: the example says how, not all of it.
    change(host!, "run-input", "Please tell me every opening hour you have for the whole of next week");
    expect(words("input-json-hint")).toContain('{"question": "Please tell me every opening hour you…"}');

    // With no input to go by, the sentence is written as a JSON text.
    composer(null);
    change(host!, "run-input", "hello there");
    expect(words("input-json-hint")).toBe('This is plain text, not JSON: put it in double quotes, for example "hello there"');

    // An input of several fields (the input panel's Raw JSON): the example sketches the fields it asks for.
    panel(schemaOf("order-router"));
    click(host!, "input-mode");
    change(host!, "run-input", "refund order A-2210");
    expect(words("input-json-hint"))
      .toBe('This is plain text, not JSON: the input takes JSON fields, for example {"order_id": "…", "amount": 0, "country": "US"}');
    expect(one("run-input")!.props["aria-describedby"]).toBe("run-input-hint");
  });

  it("Run explains instead of doing nothing", () => {
    const onSend = composer(null, { question: "When do you open?" });
    change(host!, "run-input", "Are you open on Sunday?");
    submit();
    expect(onSend).not.toHaveBeenCalled();
    expect(words("input-problem"))
      .toBe('That is not JSON yet: this is plain text; put it in double quotes under a field name, for example {"question": "Are you open on Sunday?"}');
    expect(one("input-problem")!.props.role).toBe("alert");
    // One message at the box: Run's problem takes the hint's place.
    expect(one("input-json-hint")).toBeUndefined();
    expect(one("run-input")!.props["aria-describedby"]).toBe("composer-problem");
    // Editing the box clears what Run said; ⌘↵ says it again.
    change(host!, "run-input", "Are you open on Sunday? Or Monday?");
    expect(one("input-problem")).toBeUndefined();
    press("Enter", true);
    expect(onSend).not.toHaveBeenCalled();
    expect(words("input-problem")).toContain('{"question": "Are you open on Sunday? Or Monday?"}');
    // An empty box says so, not the parser's words.
    change(host!, "run-input", "  ");
    submit();
    expect(words("input-problem")).toBe("That is not JSON yet: the box is empty");
    // JSON still being written says what the box says while it is typed, in the same words.
    change(host!, "run-input", '{"question": ');
    submit();
    expect(words("input-problem")).toBe("Unfinished, line 1: a value is missing after the colon.");
    expect(words("input-problem")).not.toContain("plain text");
    // Written as the example says, it runs.
    change(host!, "run-input", '{"question": "Are you open on Sunday?"}');
    submit();
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ question: "Are you open on Sunday?" });

    // The input panel (tree and society views) says the same, and runs nothing.
    const onRun = panel(null);
    change(host!, "run-input", "Are you open on Sunday?");
    submit();
    expect(onRun).not.toHaveBeenCalled();
    expect(words("input-problem")).toBe('That is not JSON: this is plain text; put it in double quotes, for example "Are you open on Sunday?"');
    expect(one("run-input")!.props["aria-describedby"]).toBe("run-input-problem");
  });

  it("Message/form mode offered when the entry accepts text", () => {
    // A message agent switched to JSON: the sentence typed there goes back to Message as it is, and Enter sends it.
    const onSend = composer(schemaOf("support"));
    expect(mode()).toBe("message");
    click(host!, "input-mode");
    expect(mode()).toBe("raw");
    change(host!, "run-input", "Where is my order A-1003?");
    expect(words("input-json-hint")).toContain('{"message": "Where is my order A-1003?"}');
    expect(words("input-json-switch")).toBe("Switch to Message");
    click(host!, "input-json-switch");
    expect(mode()).toBe("message");
    expect(one("input-json-hint")).toBeUndefined();
    expect(messageBox().value).toBe("Where is my order A-1003?");
    press("Enter");
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ message: "Where is my order A-1003?" });

    // The offer stays beside Run's problem, and the box's own Message switch takes the sentence too (it refused it before).
    composer(schemaOf("support"));
    click(host!, "input-mode");
    change(host!, "run-input", "My mugs arrived broken");
    submit();
    expect(words("input-json-switch")).toBe("Switch to Message");
    expect(words("input-mode")).toBe("Message");
    click(host!, "input-mode");
    expect(mode()).toBe("message");
    expect(one("input-problem")).toBeUndefined();
    expect(messageBox().value).toBe("My mugs arrived broken");

    // A form whose one required field is text: Switch to Form puts the sentence there.
    composer(topicSchema);
    expect(mode()).toBe("form");
    click(host!, "input-mode");
    change(host!, "run-input", "Free returns for Acme");
    expect(words("input-json-hint")).toContain('{"topic": "Free returns for Acme"}');
    expect(words("input-json-switch")).toBe("Switch to Form");
    click(host!, "input-json-switch");
    expect(mode()).toBe("form");
    expect(field("/topic").props.value).toBe("Free returns for Acme");

    // The input panel's form takes it the same way, and Run sends it.
    const onRun = panel(schemaOf("research-team"));
    click(host!, "input-mode");
    change(host!, "run-input", "Should Acme offer free returns?");
    expect(words("input-json-switch")).toBe("Switch to Form");
    click(host!, "input-json-switch");
    expect(mode()).toBe("form");
    expect(field("/question").props.value).toBe("Should Acme offer free returns?");
    submit();
    expect(onRun).toHaveBeenCalledExactlyOnceWith({ question: "Should Acme offer free returns?" });

    // An input of several fields does not take a sentence, and an agent that says nothing has no mode to offer.
    panel(schemaOf("order-router"));
    click(host!, "input-mode");
    change(host!, "run-input", "refund order A-2210");
    expect(one("input-json-hint")).toBeDefined();
    expect(one("input-json-switch")).toBeUndefined();
    composer(null);
    change(host!, "run-input", "hello there");
    expect(one("input-json-hint")).toBeDefined();
    expect(one("input-json-switch")).toBeUndefined();
  });
});
