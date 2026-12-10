// RED-first: exercise the existing step view, so the density regression fails on the extra header action,
// not an import of a new module. This is node-only interaction evidence, not browser acceptance.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { isGraphRoute, parseRoute, type GraphRoute } from "../router/routes.js";
import { panelFor } from "../router/selection.js";
import { startingRun } from "../run/run-model.js";
import { StepView, type StepViewProps } from "./StepView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: { capabilities: [] } } }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../fork/ForkActions.js", () => ({ NodeForkActions: () => null }));
vi.mock("../datasets/AddToDataset.js", () => ({ AddToDataset: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));

const BASE = "https://studio.example.test/workspaces/support/studio/";
const SOURCE = `${BASE}?token=query-only-fixture&key=key-only-fixture#t=fragment-only-fixture&/e/old?token=route-only-fixture`;
const checkpoint = (superstep: number): StudioCheckpoint => ({
  id: `checkpoint-${superstep}`, phase: "after_superstep", superstep, createdAt: "2026-11-16T00:00:00Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {}
});
const run = { ...startingRun("run /?&#"), checkpoints: [checkpoint(0), checkpoint(1), checkpoint(2)] };
const writeText = vi.fn<(text: string) => Promise<void>>();
let host: ActionHost | undefined;
// The extension lets the RED base accept the fixture without importing any unimplemented symbol.
let props: StepViewProps & { readonly route?: GraphRoute };
const html = () => renderToStaticMarkup(host!.tree);
const mount = () => { host = new ActionHost(() => <StepView {...props} />); return host; };
const copiedLink = () => new URL(writeText.mock.calls.at(-1)![0]);
const parsedSelection = (link: URL): GraphRoute => {
  const route = parseRoute(link.hash);
  expect(route.kind).not.toBe("home");
  if (!isGraphRoute(route)) throw new Error("A step link must reopen an entry or thread");
  return route;
};

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", { location: { href: SOURCE } });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("document", new EventTarget());
  props = {
    run, graph: undefined, nodeId: "draft /?&#", stepIndex: 1, entryId: "support / café", readOnly: true,
    where: "Step 2 of 3", close: () => undefined, openFork: undefined
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Copy link to this step", () => {
  it("keeps copying in the existing step menu, leaving only two header controls at rest", async () => {
    const edit = vi.fn<() => void>();
    props = { ...props, readOnly: false, moreMenu: [{ id: "edit", label: "Edit code", testId: "step-edit-code", select: edit }] };
    const page = mount();
    expect(controls(page.tree, "step-menu")).toHaveLength(1);
    expect(controls(page.tree, "step-copy-link")).toHaveLength(0);
    const header = html().match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(header.match(/<button\b/g)).toHaveLength(2);
    click(page, "step-menu");
    expect(html()).toMatch(/<button[^>]*role="menuitem"[^>]*data-testid="step-copy-link"/);
    click(page, "step-edit-code");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(controls(page.tree, "step-copy-link")).toHaveLength(0);
    click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(controls(page.tree, "step-copy-link")).toHaveLength(0);
    expect(html()).not.toContain('role="menu"');
    expect(html()).toContain("Link copied");
  });

  it("copies a token-free absolute entry link and round-trips the selected run, step and node", async () => {
    const page = mount(); click(page, "step-menu");
    expect(html()).toContain("Copy link to this step"); // Available in the read-only step view too.
    click(page, "step-copy-link"); await page.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    const link = copiedLink();
    expect(`${link.origin}${link.pathname}`).toBe(BASE);
    expect(link.search).toBe("");
    for (const token of ["query-only-fixture", "key-only-fixture", "fragment-only-fixture", "route-only-fixture"]) {
      expect(link.href).not.toContain(token);
    }
    const route = parsedSelection(link);
    expect(route).toMatchObject({ kind: "entry", entryId: props.entryId, runId: run.runId, step: 2, nodeId: props.nodeId, view: "graph" });
    expect(panelFor(route, { hasRun: true, readOnly: true, inputOpen: false, stepCount: 3 })).toEqual({ kind: "node", nodeId: props.nodeId });
    expect(html()).toContain("Link copied");
    expect(controls(page.tree, "step-link-fallback")).toHaveLength(0);
    props = { ...props, run: undefined }; page.render();
    expect(controls(page.tree, "step-copy-link")).toHaveLength(0); // No link to an unrun node.
  });

  it("preserves a thread's graph context but uses the displayed run and checkpoint rather than stale route selection", async () => {
    props = { ...props, callsOpen: true, route: {
      kind: "thread", threadId: "conversation / café", runId: "stale-run", step: 99, nodeId: "stale-node", tab: "fork", xray: 2, focusId: "workflow/child"
    } };
    const page = mount(); click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(parsedSelection(copiedLink())).toMatchObject({
      kind: "thread", threadId: "conversation / café", runId: run.runId, nodeId: props.nodeId,
      step: 2, tab: "calls", xray: 2, focusId: "workflow/child", view: "graph"
    });
  });

  it("opens the newest node selection without inheriting an older step or an editing tab", async () => {
    props = { ...props, stepIndex: undefined, route: {
      kind: "entry", entryId: props.entryId, runId: run.runId, step: 3, nodeId: "previous", tab: "settings", xray: 0
    } };
    const page = mount(); click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(parsedSelection(copiedLink())).toMatchObject({ nodeId: props.nodeId, step: undefined, tab: undefined, view: "graph" });
  });

  it.each(["missing", "denied", "throws"] as const)("offers a read-only token-free field when clipboard access is %s", async (failure) => {
    if (failure === "missing") vi.stubGlobal("navigator", {});
    else if (failure === "denied") writeText.mockRejectedValue(new Error("Not allowed"));
    else writeText.mockImplementation(() => { throw new Error("Not available"); });
    const page = mount(); click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    const fields = controls(page.tree, "step-link-fallback");
    expect(fields).toHaveLength(1);
    const link = new URL(String(fields[0]!.props.value));
    expect(link.href).not.toContain("fixture");
    expect(parsedSelection(link)).toMatchObject({ runId: run.runId, nodeId: props.nodeId, step: 2 });
    expect(html()).toMatch(/<input[^>]*readonly=""/);
    expect(html()).toContain("Link to this step");
    expect(html()).not.toContain("Link copied");
  });

  it("clears the fallback when the selected checkpoint changes and copies the newly shown step", async () => {
    writeText.mockRejectedValueOnce(new Error("Not allowed"));
    const page = mount(); click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(controls(page.tree, "step-link-fallback")).toHaveLength(1);
    props = { ...props, stepIndex: 0 }; page.render();
    expect(controls(page.tree, "step-link-fallback")).toHaveLength(0);
    click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(parsedSelection(copiedLink()).step).toBe(1);
    expect(html()).toContain("Link copied");
  });

  it("does not show a previous step's delayed clipboard failure after selection changes", async () => {
    const pending = deferred<void>(); writeText.mockReturnValueOnce(pending.promise);
    const page = mount(); click(page, "step-menu"); click(page, "step-copy-link");
    expect(html()).not.toContain("Link copied");
    props = { ...props, nodeId: "next-node", stepIndex: 2 }; page.render();
    pending.reject(new Error("Not allowed")); await page.settle();
    expect(controls(page.tree, "step-link-fallback")).toHaveLength(0);
    click(page, "step-menu"); click(page, "step-copy-link"); await page.settle();
    expect(parsedSelection(copiedLink())).toMatchObject({ nodeId: "next-node", step: 3 });
  });
});
