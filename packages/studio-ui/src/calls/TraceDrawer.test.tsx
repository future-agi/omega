// The trace drawer follows the page: it reads the trace again whenever what the page shows of the run changes (the
// header's status, any node's status), and never for a change the page does not show (the order nodes were seen in).
import { describe, expect, it } from "vitest";
import { pageStateOf } from "./TraceDrawer.js";

describe("the trace drawer's page state", () => {
  const waiting = { status: "waiting", nodes: { input: "done", assist: "waiting" } } as const;

  it("is the same for the same header and nodes, whatever order the nodes were seen in", () => {
    expect(pageStateOf(waiting)).toBe(pageStateOf({ status: "waiting", nodes: { assist: "waiting", input: "done" } }));
    expect(pageStateOf(undefined)).toBe("");
  });

  it("changes when the header's status or any node's status changes (a decision, a step that ends or starts)", () => {
    const states = [
      pageStateOf(waiting),
      pageStateOf({ ...waiting, status: "running" }),
      pageStateOf({ status: "running", nodes: { input: "done", assist: "running" } }),
      pageStateOf({ status: "running", nodes: { input: "done", assist: "done", export: "running" } }),
      pageStateOf({ status: "succeeded", nodes: { input: "done", assist: "done", export: "done" } })
    ];
    expect(new Set(states).size).toBe(states.length);
  });
});
