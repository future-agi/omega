import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

function saved(overrides: Partial<StudioCheckpoint> = {}): StudioCheckpoint {
  return { id: "checkpoint", createdAt: "2026-01-01T00:00:00Z", phase: "after_superstep", superstep: 0,
    state: { count: 1 }, completedNodeIds: ["a", "b"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["c"], ...overrides };
}
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
async function row(checkpoint: StudioCheckpoint) {
  host?.unmount();
  const page: StudioHistoryPage = { order: "newest_first", before: null, items: [{ runId: "run", threadId: "thread", checkpoint }] };
  connectionState.connection.call.mockResolvedValue(page);
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run" run={undefined} threadId="thread" focus={undefined} />);
  await host.settle();
  const rows = controls(host.tree, "thread-history-checkpoint");
  expect(rows).toHaveLength(1);
  return renderToStaticMarkup(rows[0]!);
}

it("names the nodes that just ran in the checkpoint's line and the nodes that run next in its details", async () => {
  const [summary, details] = (await row(saved())).split("</summary>");
  expect(summary).toContain("After A, B");
  expect(details).toContain("<dt>Next node</dt><dd>C</dd>");
});

it("explains that the run ends after a step with no next nodes", async () => {
  expect(await row(saved({ nextNodeIds: [] }))).toContain("<dt>Next node</dt><dd>nothing (the run ends here)</dd>");
});

it("does not call an empty waiting checkpoint the end of the run", async () => {
  const html = await row(saved({ phase: "waiting", completedNodeIds: [], nextNodeIds: [] }));
  expect(html).not.toMatch(/After |<dt>Next node<\/dt><dd>(?!None<)/);
  expect(html).toContain("Waiting");
});

for (const field of ["completedNodeIds", "nextNodeIds"] as const) {
  it.each(["missing", "inherited", "not an array", "invalid id"] as const)(`omits only the ${field === "completedNodeIds" ? "after-nodes" : "Next"} part when its list is %s`, async (kind) => {
    const checkpoint = saved();
    Reflect.deleteProperty(checkpoint, field);
    if (kind === "inherited") Object.setPrototypeOf(checkpoint, { [field]: ["not-own"] });
    if (kind === "not an array") Reflect.set(checkpoint, field, "not-an-array");
    if (kind === "invalid id") Reflect.set(checkpoint, field, ["node", 4]);
    const html = await row(checkpoint);
    expect(html).not.toContain(field === "completedNodeIds" ? "After A, B" : "<dt>Next node</dt><dd>C</dd>");
    expect(html).toContain(field === "completedNodeIds" ? "<dt>Next node</dt><dd>C</dd>" : "After A, B");
  });
}

const nextLabels = (html: string) => [...html.matchAll(/<dt>Next node<\/dt><dd>(.*?)<\/dd>/gs)].map(([, label]) => label);

it("omits every node from malformed lists while keeping the other list", async () => {
  for (const field of ["completedNodeIds", "nextNodeIds"] as const) {
    for (const kind of ["missing", "inherited", "not an array", "invalid id"] as const) {
      const checkpoint = saved();
      Reflect.deleteProperty(checkpoint, field);
      if (kind === "inherited") Object.setPrototypeOf(checkpoint, { [field]: ["not-own"] });
      if (kind === "not an array") Reflect.set(checkpoint, field, "not-an-array");
      if (kind === "invalid id") Reflect.set(checkpoint, field, ["node", 4]);
      const html = await row(checkpoint);
      const context = `${field}: ${kind}`;
      if (field === "completedNodeIds") {
        expect(html, context).not.toMatch(/\bAfter\s/);
        expect(nextLabels(html), context).toEqual(["C"]);
      } else {
        expect(html, context).toContain("After A, B");
        expect(nextLabels(html), context).toEqual(["None"]);
      }
    }
  }
});

it("ignores a list with a missing slot instead of showing an inherited entry", async () => {
  const sparse: string[] = ["a"];
  sparse.length = 2;
  Object.setPrototypeOf(sparse, Object.assign(Object.create(Array.prototype) as object, { 1: "inherited" }));
  const html = await row(saved({ completedNodeIds: sparse }));
  expect(html).not.toContain("inherited");
  expect(html).not.toContain("After A");
  expect(html).toContain("<dt>Next node</dt><dd>C</dd>");
});

it("omits the entire completed-node label for a sparse list", async () => {
  const sparse: string[] = ["a"];
  sparse.length = 2;
  Object.setPrototypeOf(sparse, Object.assign(Object.create(Array.prototype) as object, { 1: "inherited" }));
  const html = await row(saved({ completedNodeIds: sparse }));
  expect(html).not.toMatch(/\bAfter\s/);
  expect(nextLabels(html)).toEqual(["C"]);
});

it("keeps the step, phase and saved state when neither node list is present", async () => {
  const checkpoint = saved();
  Reflect.deleteProperty(checkpoint, "completedNodeIds");
  Reflect.deleteProperty(checkpoint, "nextNodeIds");
  const html = await row(checkpoint);
  expect(html).not.toMatch(/After |<dt>Next node<\/dt><dd>(?!None<)/);
  expect(html).toContain("Saved · count: 1");
  expect(html).toContain("<dt>Turn</dt><dd>Turn 1</dd>");
  expect(html).toMatch(/<dt>count<\/dt><dd[^>]*><span[^>]*>1<\/span><\/dd>/);
});

it("shows Step 1 and the after-superstep phase with both node lists absent", async () => {
  const checkpoint = saved();
  Reflect.deleteProperty(checkpoint, "completedNodeIds");
  Reflect.deleteProperty(checkpoint, "nextNodeIds");
  const html = await row(checkpoint);
  expect([...html.matchAll(/<dt>Checkpoint<\/dt><dd>(.*?)<\/dd>/gs)].map(([, label]) => label))
    .toEqual(["Step 1 · after superstep"]);
});
