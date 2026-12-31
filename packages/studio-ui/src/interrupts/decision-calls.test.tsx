// An approval that lists several guarded calls offers one checkbox per call; an unchecked call is sent as denied.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { markupText } from "../testing/markup-text.js";
import { questionsAsWait } from "./approval-calls.js";
import { ApprovalForm, ToolDecisionForm } from "./DecisionForms.js";
import { approvable } from "./useDecideAll.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

const interrupt: StudioInterrupt = {
  id: "i1", runId: "run-a", threadId: "t", entryId: "guarded", workflowId: "guarded", kind: "approval", nodeId: "agent", label: "Omega Agents: 2 guarded calls", key: "k",
  checkpointId: "cp", reason: "Approve", answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  input: { sessionId: "s", requests: [
    { callId: "c-a", toolName: "workspace_edit", arguments: { path: "a.txt" }, reason: "write" },
    { callId: "c-b", toolName: "workspace_edit", arguments: { path: "b.txt" }, reason: "write" }
  ] },
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};

describe("per-call approval form", () => {
  it("lists each guarded call and sends unchecked ones as denied", () => {
    const spy = vi.fn();
    host = new ActionHost(() => createElement(ApprovalForm, { interrupt, busy: false, problems: new Map(), decide: spy }));
    const html = () => renderToStaticMarkup(host!.tree);
    expect(controls(host.tree, "decision-call")).toHaveLength(2);
    const submit = () => (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    submit();
    expect(spy).toHaveBeenLastCalledWith("approve", "", undefined, undefined, undefined);
    controls(host.tree, "decision-call")[1]!.props.onChange!({ target: { value: "", checked: false } }); host.render();
    expect(html()).toContain("Approve 1 of 2");
    submit();
    expect(spy).toHaveBeenLastCalledWith("approve", "", undefined, undefined, { "c-a": true, "c-b": false });
    controls(host.tree, "decision-call")[0]!.props.onChange!({ target: { value: "", checked: false } }); host.render();
    expect(html()).not.toContain("decision-approve");
    expect(html()).toContain("No call is checked.");
  });
});


describe("the calls beside their boxes", () => {
  const lines = (...calls: { toolName: string; arguments: unknown }[]) => {
    const requests = calls.map((call, at) => ({ callId: `c-${at}`, reason: "write", ...call }));
    host = new ActionHost(() => createElement(ApprovalForm, { interrupt: { ...interrupt, input: { sessionId: "s", requests } as unknown as StudioInterrupt["input"] }, busy: false, problems: new Map(), decide: () => undefined }));
    return controls(host.tree, "omega-agent-call-line").map((line) => markupText(renderToStaticMarkup(line)).replace(/&quot;/g, '"'));
  };

  it("have the number and the words of the request above, with the file or the first argument", () => {
    expect(lines(
      { toolName: "file_write", arguments: { path: "out/a  b.txt", content: "x" } },
      { toolName: "workspace_edit", arguments: { path: "out/b.txt", oldText: "1", newText: "2" } },
      { toolName: "pay", arguments: { euro: 5, to: "Lind" } },
      { toolName: "pay", arguments: { euro: "5" } },
      { toolName: "list", arguments: {} },
      { toolName: "odd", arguments: undefined }
    )).toEqual([
      "1 of 6: Write out/a␣␣b.txt",
      "2 of 6: Change out/b.txt",
      "3 of 6: Run pay with euro number 5",
      "4 of 6: Run pay with euro text 5",
      "5 of 6: Run list",
      "6 of 6: Run odd"
    ]);
  });

  it("show a direction mark as a box, and say where a long argument is cut", () => {
    const [turned, long, list] = lines(
      { toolName: "pay", arguments: { euro: "\u202E0001" } },
      { toolName: "send", arguments: { body: `${"a".repeat(80)}\nTHE END` } },
      { toolName: "send", arguments: { to: ["a@example.com", "b@example.com"] } }
    );
    expect(turned).toBe("1 of 3: Run pay with euro text U+202E0001");
    expect(long).toBe(`2 of 3: Run send with body text ${"a".repeat(60)}…`);
    expect(renderToStaticMarkup(controls(host!.tree, "omega-agent-call-line")[1]!)).toContain('aria-label="cut here; the whole of it stands above"');
    expect(list).toBe('3 of 3: Run send with to list of 2 [ "a@example.com", "b@example.com" ]');
  });
});

describe("server-listed review decisions", () => {
  it.each(["approve", "reject"] as const)("shows only %s on a restricted child approval", (kind) => {
    const decide = vi.fn();
    const child: StudioInterrupt = { ...interrupt, input: null, key: "child/review", nodeId: "child", decisions: [kind] };
    host = new ActionHost(() => createElement(ApprovalForm, { interrupt: child, busy: false, problems: new Map(), decide }));
    expect(controls(host.tree, "decision-approve")).toHaveLength(kind === "approve" ? 1 : 0);
    expect(controls(host.tree, "decision-reject")).toHaveLength(kind === "reject" ? 1 : 0);
    if (kind === "reject") {
      (controls(host.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
      expect(decide).not.toHaveBeenCalled();
    }
  });

  it("gives an agent's question the form of its answer, and no Approve or Reject", () => {
    const ask = { question: "Which color?", schema: { type: "object", properties: { color: { type: "string", enum: ["red", "blue"] } }, required: ["color"] } };
    const question = { callId: "q1", toolName: "omega_ask_color", arguments: {}, reason: "Waits for a person's answer", ask };
    const write = { callId: "w1", toolName: "file_write", arguments: { path: "a.txt", content: "x" }, reason: "Writes" };
    const asking = (...requests: object[]): StudioInterrupt => ({ ...interrupt, input: { sessionId: "s", agent: "main", requests } as unknown as StudioInterrupt["input"] });
    const render = (row: StudioInterrupt) => renderToStaticMarkup(createElement(ApprovalForm, { interrupt: row, busy: false, problems: new Map(), decide: () => undefined }));
    const alone = render(asking(question));
    expect(alone).toContain("Which color?");
    expect(alone).toContain("decision-answer");
    expect(alone).not.toMatch(/decision-approve|decision-reject|decision-reason|decision-calls/);
    // The call of the same request keeps its box, with the number it has in the words above.
    const beside = render(asking(question, write));
    expect(beside.match(/data-testid="decision-call"/g)).toHaveLength(1);
    expect(beside).toContain("2 of 2");
    // What is sent: one answer per question, by its call. Approve all never takes it: it holds no answer.
    expect(questionsAsWait(asking(question, write)).answerSchema).toEqual({ type: "object", required: ["q1"], additionalProperties: false,
      properties: { q1: { ...ask.schema, title: "Which color?" } } });
    expect(approvable([asking(question), asking(write)])).toHaveLength(1);
  });

  it("displays remote arguments without an editor but keeps ordinary tool arguments editable", () => {
    const tool: StudioInterrupt = {
      ...interrupt, kind: "tool", input: { sides: 6 }, tool: { toolName: "mcp:dice/roll", callId: "c1", inputSchema: null, tag: null, risk: null }
    };
    const render = (row: StudioInterrupt) => renderToStaticMarkup(createElement(ToolDecisionForm, {
      interrupt: row, busy: false, problems: new Map(), decide: () => undefined
    }));
    const remote = render({ ...tool, remoteMcp: true });
    expect(remote).toContain("tool-original-arguments");
    expect(remote).toContain("decision-approve");
    expect(remote).toContain("decision-reject");
    expect(remote).not.toMatch(/tool-raw|tool-mode|decision-respond/);
    // An ordinary call reads its arguments and offers Edit arguments (the editor opens on it).
    expect(render(tool)).toContain("tool-edit");
    expect(render({ ...tool, decisions: ["reject"] })).not.toContain("decision-approve");
  });
});
