// What the JSON box tells a first-time user, and how it says what is wrong with their typing, for a graph with no input
// form: where to look for the keys, a gentle live word for unfinished JSON in the same words Run uses, a plain note when
// the top level is not an object, a status line that always has its place, and a recent input shown whole.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { Composer } from "./Composer.js";
import * as recall from "./recall.js";
import { recallList, rememberInput } from "./recall.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type NodeProps = { children?: ReactNode; value?: unknown; "aria-invalid"?: boolean; onSubmit?: (event: { preventDefault: () => void }) => void; [key: string]: unknown };
let host: ActionHost | undefined;
let serial = 0;
const nodes = (node: ReactNode): ReactElement<NodeProps>[] =>
  Children.toArray(node).flatMap((child) => isValidElement<NodeProps>(child) ? [child, ...nodes(child.props.children)] : []);
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<NodeProps> | undefined;
const text = (node: ReactNode): string => Children.toArray(node).map((child) => isValidElement<NodeProps>(child) ? text(child.props.children) : String(child)).join("");
const words = (id: string) => { const node = one(id); return node === undefined ? undefined : text(node.props.children); };
const submit = () => { one("input-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render(); };

function composer(lastInput?: unknown, entryId = `guidance-${++serial}`, where: string | null = "agents/nested.ts (export nested)") {
  const onSend = vi.fn();
  host?.unmount();
  host = new ActionHost(() => <Composer entryId={entryId} agent="Nested" schema={null} lastInput={lastInput} phase={{ kind: "idle" }}
    onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} {...(where === null ? {} : { where })} />);
  return onSend;
}
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("document", { activeElement: null, getElementById: () => null }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });
const pause = () => { vi.advanceTimersByTime(1500); host!.render(); };

describe("the first run on a graph that lists no input", () => {
  it("shows a worked example of the shape and says where its keys are, never a bare {} alone", () => {
    composer();
    const note = words("input-note")!;
    expect(note).toContain("for example {\"topic\": \"refunds\", \"depth\": 2}");
    expect(note).toContain("the keys are the ones its own code reads");
    expect(words("input-where")).toBe("What does this graph expect? Look in agents/nested.ts (export nested).");
  });

  it("says where to look even when the entry names no file", () => {
    composer(undefined, undefined, null);
    expect(words("input-where")).toBe("What does this graph expect? Look in its code.");
  });

  it("keeps the last-input sentence, with no first-use help, once the graph has been run", () => {
    composer({ topic: "refunds" });
    expect(words("input-note")).toBe("This is the last input Nested ran with. Change it, then Run.");
    expect(one("input-where")).toBeUndefined();
  });
});

describe("unfinished JSON", () => {
  it("gets a quiet word after a short pause in typing, and none while typing", () => {
    composer();
    change(host!, "run-input", '{\n  "topic": "refunds",\n  "depth": ');
    expect(one("input-json-unfinished")).toBeUndefined();
    pause();
    expect(words("input-json-unfinished")).toBe("Unfinished, line 3: a value is missing after the colon.");
    expect(one("run-input")!.props["aria-invalid"]).toBe(false);
    change(host!, "run-input", '{"a": 1}');
    expect(one("input-json-unfinished")).toBeUndefined();
  });

  it("is said on Run in the same words", () => {
    const onSend = composer();
    change(host!, "run-input", '{"a": 1');
    pause();
    const live = words("input-json-unfinished");
    submit();
    expect(onSend).not.toHaveBeenCalled();
    expect(live).toBe("Unfinished, line 1: the { opened here is never closed: add a } at the end.");
    expect(words("input-problem")).toBe(live);
  });

  it("uses one wording for a mistake live and on Run", () => {
    composer();
    change(host!, "run-input", '{"topic": "refunds",}');
    const live = (one("input-json-live")!.props.children as ReactNode[])[0];
    submit();
    expect(words("input-problem")).toBe(live);
    expect(live).toBe("Line 1: remove the comma before }.");
  });
});

describe("a top level that is not an object", () => {
  it.each([
    ['"hello"', "This sends a text value, not an object."],
    ["[1, 2]", "This sends a list, not an object."],
    ["42", "This sends a number, not an object."],
    ["true", "This sends true or false, not an object."],
    ["null", "This sends null, not an object."]
  ])("%s says what will be sent, before Run, and does not block it", (typed, note) => {
    const onSend = composer();
    change(host!, "run-input", typed);
    expect(words("input-send-note")).toBe(note);
    submit();
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("is silent for an object", () => {
    composer();
    change(host!, "run-input", '{"a": 1}');
    expect(one("input-send-note")).toBeUndefined();
  });
});

describe("the status line", () => {
  it("is always there, empty or full, so a message arriving does not add a line", () => {
    composer();
    expect(one("input-status")).toBeDefined();
    expect(words("input-status")).toBe("");
    change(host!, "run-input", '{"a": 1,}');
    expect(words("input-status")).toContain("Line 1: remove the comma before }.");
  });
});

describe("a recent input and the recall key", () => {
  it("carries its whole value, pretty-printed, for hover and focus", () => {
    const entryId = `guidance-chip-${++serial}`;
    rememberInput(recallList(undefined, entryId), { topic: "a very long topic about refunds and returns and exchanges", depth: 2 });
    composer(undefined, entryId);
    const chip = one("recent-input")!;
    expect(chip.props["data-full"]).toBe(JSON.stringify({ topic: "a very long topic about refunds and returns and exchanges", depth: 2 }, null, 2));
  });

  it("is named Ctrl+↑ off a Mac and ⌘↑ on one", () => {
    const keys = (recall as unknown as { recallKeys?: (platform: string) => readonly string[] }).recallKeys;
    expect(keys?.("MacIntel")).toEqual(["⌘", "↑"]);
    expect(keys?.("iPhone")).toEqual(["⌘", "↑"]);
    expect(keys?.("Linux x86_64")).toEqual(["Ctrl", "↑"]);
    expect(keys?.("Win32")).toEqual(["Ctrl", "↑"]);
  });
});
