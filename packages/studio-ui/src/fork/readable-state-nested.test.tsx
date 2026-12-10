// The fork result's readable State leaves run, session and trace ids out at every depth (a step's record under
// `nodes.<name>` carries them); the Raw view still shows the state as the server returned it.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadableState } from "./ReadableState.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const state = {
  nodes: { draft: { content: "Edited note.", run_id: "run_nested_1", session_id: "session_nested_1", trace_id: "trace_nested_1",
    meta: { runId: "run_deeper_1", traceId: "trace_deeper_1", sessionId: "session_deeper_1", source: "reviewer" } } },
  run_id: "run_top_1",
  state: { title: "Edited title" }
};
const ids = ["run_nested_1", "session_nested_1", "trace_nested_1", "run_deeper_1", "trace_deeper_1", "session_deeper_1", "run_top_1"];
const labels = ["run_id", "session_id", "trace_id", "runId", "traceId", "sessionId"];

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const shown = () => renderToStaticMarkup(<>{controls(host!.tree, "edit-state-after")}</>);

describe("the fork result's readable State", () => {
  it("leaves nested run, session and trace ids out of the readable view and keeps them in Raw", () => {
    host = new ActionHost(() => <ReadableState value={state} label="State after the fork" testId="edit-state-after" />);
    const readable = shown();
    expect(readable).toContain("Edited note.");
    expect(readable).toContain("reviewer");
    expect(readable).toContain("<dt>title</dt>");
    for (const id of ids) expect(readable.includes(id), id).toBe(false);
    for (const label of labels) expect(readable.includes(`<dt>${label}</dt>`), label).toBe(false);
    click(host, "edit-state-after-raw");
    const raw = shown();
    for (const id of ids) expect(raw.includes(id), id).toBe(true);
    for (const label of labels) expect(raw.includes(`&quot;${label}&quot;`), label).toBe(true);
  });
});
