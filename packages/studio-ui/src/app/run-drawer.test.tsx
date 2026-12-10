// A decision's "run record" link names the turn the decision was made in (verdict S1-r11 follow-up): the drawer shows
// that turn's record, not the record of the turn the page shows, so an earlier turn's decision opens on its own entry.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";

const mode = vi.hoisted(() => ({ real: false }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../receipts/RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  listReceipts: vi.fn(async () => ({ receipts: [] })),
  verifyReceipts: vi.fn(async () => ({ ok: true, length: 0 }))
}));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
let mounted: ActionHost | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; mode.real = false; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
import type { RunModel } from "../run/run-model.js";

// One drawer that prints what it was given: the run it is about, whether the page's live run came with it, its focus.
vi.mock("./registry.js", async () => {
  const { createElement } = await import("react");
  const { AuditDrawer } = await import("../receipts/AuditDrawer.js");
  const Drawer = (props: import("./registry.js").DrawerProps) => mode.real ? createElement(AuditDrawer, props) : createElement("p", {
    "data-run": props.runId ?? "", "data-live": props.run === undefined ? "none" : "shown", "data-focus": props.focus ?? ""
  });
  return { STUDIO_DRAWERS: [{ id: "audit", label: "Run record", Drawer }] };
});

const { drawerRunId, RunDrawerHost } = await import("./run-drawer.js");

const shown = { runId: "run_3" } as unknown as RunModel;
const host = (open: { id: string; focus: string | undefined; runId?: string }) => renderToStaticMarkup(
  <RunDrawerHost control={{ open, openDrawer: () => undefined, close: () => undefined }} entryId="support" runId="run_3"
    threadId="thread_1" run={shown} />
);

describe("the run drawer's run", () => {
  it("is the run it was asked for, else the run the page shows", () => {
    expect(drawerRunId({ id: "audit", focus: "receipt_1", runId: "run_1" }, "run_3")).toBe("run_1");
    expect(drawerRunId({ id: "audit", focus: "receipt_3" }, "run_3")).toBe("run_3");
    expect(drawerRunId({ id: "audit", focus: undefined, runId: undefined }, undefined)).toBeUndefined();
  });

  it("an earlier turn's decision opens that turn's record on its entry, without the shown turn's live run", async () => {
    const html = host({ id: "audit", focus: "receipt_1", runId: "run_1" });
    expect(html).toContain('data-run="run_1"');
    expect(html).toContain('data-live="none"');
    expect(html).toContain('data-focus="receipt_1"');
    mode.real = true;
    vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.spyOn(api.runs, "listEvaluations").mockResolvedValue({ protocol: "studio-run-evaluations/1", evaluations: [] });
    vi.spyOn(api.runs, "evaluate").mockRejectedValue(new Error("Unexpected evaluation"));
    vi.spyOn(api, "run").mockRejectedValue(new Error("Unexpected run start"));
    mounted = new ActionHost(() => <RunDrawerHost
      control={{ open: { id: "audit", focus: "receipt_1", runId: "run_1" }, openDrawer: () => undefined, close: () => undefined }}
      entryId="support" runId="run_3" threadId="thread_1" run={shown} />);
    await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledExactlyOnceWith("run_1");
    expect(renderToStaticMarkup(mounted.tree)).toContain("Saved evaluations");
    expect(api.runs.evaluate).not.toHaveBeenCalled(); expect(api.run).not.toHaveBeenCalled();
  });

  it("the shown turn's own record (the ⋯ menu, or its own decision) keeps the page's run and its live model", () => {
    expect(host({ id: "audit", focus: undefined })).toContain('data-run="run_3" data-live="shown"');
    expect(host({ id: "audit", focus: "receipt_3", runId: "run_3" })).toContain('data-run="run_3" data-live="shown"');
  });
});
