// A graph that declares no input schema starts a run like a form, not a blank JSON box: the box starts from the last input
// (or an example, else `{}` with a sentence of help), says what is wrong while a person types and at which line, blocks
// a send that cannot work, formats with one click, lists recent inputs to reuse, and shows a message box when the graph
// takes messages (sent in the graph's message shape). Node hook/event tests with the package's ActionHost, as
// ux-json-input.test.tsx does: the real Composer callbacks run unchanged.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { Composer } from "./Composer.js";
import { composerShape, messageInput, type InputSchema } from "./composer-shape.js";
import { recallList, rememberInput } from "./recall.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type NodeProps = { children?: ReactNode; value?: unknown; "aria-invalid"?: boolean; "data-mode"?: string; onSubmit?: (event: { preventDefault: () => void }) => void };
let host: ActionHost | undefined;
let serial = 0;
const nodes = (node: ReactNode): ReactElement<NodeProps>[] =>
  Children.toArray(node).flatMap((child) => isValidElement<NodeProps>(child) ? [child, ...nodes(child.props.children)] : []);
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<NodeProps> | undefined;
const words = (id: string) => { const props = one(id)?.props.children; return Array.isArray(props) ? props.join("") : props; };
const box = () => one("run-input")!.props.value as string;
const submit = () => { one("input-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render(); };

function composer(schema: InputSchema | null, lastInput?: unknown, entryId = `friendly-${++serial}`) {
  const onSend = vi.fn();
  host?.unmount();
  host = new ActionHost(() => <Composer entryId={entryId} agent="Nested" schema={schema} lastInput={lastInput} phase={{ kind: "idle" }}
    onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
  return onSend;
}
beforeEach(() => { vi.stubGlobal("document", { activeElement: null, getElementById: () => null }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the starter of a schema-less graph's JSON box", () => {
  it("is the last input it ran with, said in one plain sentence", () => {
    composer(null, { topic: "refunds", depth: 2 });
    expect(JSON.parse(box())).toEqual({ topic: "refunds", depth: 2 });
    expect(words("input-note")).toBe("This is the last input Nested ran with. Change it, then Run.");
  });

  it("is `{}` with one sentence of help the first time: never the old 'doesn't say what it takes' lecture", () => {
    composer(null);
    expect(box()).toBe("{}");
    expect(words("input-note")).toBe("Nested doesn't list what it takes. Write the input as JSON, for example {\"topic\": \"refunds\", \"depth\": 2}; the keys are the ones its own code reads.");
    expect(words("input-note")).not.toContain("has not been given anything yet");
  });
});

describe("live validation", () => {
  it("says what is wrong, at the line, while typing; says nothing while the JSON is fine or the box is empty", () => {
    composer(null);
    change(host!, "run-input", '{\n  "topic": "refunds",\n  "depth": \n}');
    expect((one("input-json-live")!.props.children as ReactNode[])[0]).toBe("Line 4: a value is missing after the colon.");
    expect(String((one("input-json-goto")!.props.children as ReactNode[]).join(""))).toBe("Show line 4");
    expect(one("run-input")!.props["aria-invalid"]).toBe(true);
    change(host!, "run-input", '{\n  "topic": "refunds",\n  "depth": 2\n}');
    expect(one("input-json-live")).toBeUndefined();
    expect(one("run-input")!.props["aria-invalid"]).toBe(false);
    change(host!, "run-input", "");
    expect(one("input-json-live")).toBeUndefined();
  });

  it("blocks a send that cannot work, with the same words, and sends valid input unchanged", () => {
    const onSend = composer(null);
    change(host!, "run-input", '{"topic": "refunds",}');
    submit();
    expect(onSend).not.toHaveBeenCalled();
    expect(words("input-problem")).toBe("Line 1: remove the comma before }.");
    change(host!, "run-input", '{"topic": "refunds"}');
    submit();
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ topic: "refunds" });
  });

  it("keeps the plain-text help for a sentence typed where JSON goes (no line message on top of it)", () => {
    composer(null);
    change(host!, "run-input", "Tell me about refunds");
    expect(words("input-json-hint")).toContain("This is plain text, not JSON");
    expect(one("input-json-live")).toBeUndefined();
  });
});

describe("Format", () => {
  it("lays valid JSON out on lines in one click, and is not offered while the text does not parse", () => {
    composer(null);
    change(host!, "run-input", '{"topic":"refunds","depth":2}');
    expect(words("input-format")).toBe("Format");
    click(host!, "input-format");
    expect(box()).toBe('{\n  "topic": "refunds",\n  "depth": 2\n}');
    change(host!, "run-input", '{"topic":');
    expect(one("input-format")).toBeUndefined();
  });
});

describe("Recent inputs", () => {
  it("lists earlier inputs of this graph, newest first, and one click puts it in the box", () => {
    const entryId = `friendly-recent-${++serial}`;
    rememberInput(recallList(undefined, entryId), { topic: "older" });
    rememberInput(recallList(undefined, entryId), { topic: "newer", depth: 3 });
    composer(null, undefined, entryId);
    expect(words("recent-inputs-title")).toBe("Recent inputs");
    const chips = controls(host!.tree, "recent-input");
    expect(chips.map((chip) => String(chip.props.children).replace(/,/g, ""))).toEqual(["topic newer · depth 3", "topic older"]);
    click(host!, "recent-input", 1);
    expect(JSON.parse(box())).toEqual({ topic: "older" });
  });

  it("is not shown when the graph has none", () => {
    composer(null, undefined, `friendly-none-${++serial}`);
    expect(one("recent-inputs-title")).toBeUndefined();
  });
});

describe("a graph that takes messages", () => {
  const history = { type: "array", items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } } } };

  it("is detected from the schema or from the last input's shape, and shows a message box", () => {
    expect(composerShape({ type: "object", properties: { messages: history } })).toMatchObject({ kind: "message", key: "messages", list: true });
    expect(composerShape(null, { messages: [{ role: "user", content: "hi" }] })).toMatchObject({ kind: "message", key: "messages", list: true });
    expect(composerShape(null, { messages: [] })).toMatchObject({ kind: "message", list: true });
    // Not messages: other keys beside, or something else under `messages`.
    expect(composerShape(null, { messages: [{ role: "user", content: "hi" }], user: "ada" })).toEqual({ kind: "raw" });
    expect(composerShape(null, { messages: "hi" })).toEqual({ kind: "raw" });
    expect(composerShape(null, { topic: "refunds" })).toEqual({ kind: "raw" });
  });

  it("sends what is typed in the graph's message shape", () => {
    const shape = composerShape(null, { messages: [{ role: "user", content: "hi" }] });
    if (shape.kind !== "message") throw new Error("expected a message box");
    expect(messageInput(shape, "Where is my order?")).toEqual({ messages: [{ role: "user", content: "Where is my order?" }] });
    // A graph that declares one string field keeps its own shape.
    expect(messageInput({ kind: "message", key: "question", title: undefined, examples: [] }, "Hi")).toEqual({ question: "Hi" });
  });
});
