// Small checks for review fixes: the reviewed list (failed read, thread title, Reopen name),
// run assistant reads after a connection change, the kept project without storage, and run titles after failed reads.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunListItem } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "./presets/actions.test-helpers.js";
import { ReviewedList } from "./annotation-queues/ReviewedList.js";
import { useRunAssistants } from "./presets/run-assistants.js";
import { keepProject, readKeptProject } from "./projects/project-choice-store.js";
import { useRunRowTitles } from "./runs/run-title.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), connection: undefined as unknown, epoch: 0 }));
vi.mock("react", async (original) => (await import("./presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: h.connection, epoch: h.epoch, gate: { kind: "ready" } }) }));
vi.mock("./interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("./interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const CREATED = "2026-11-19T10:00:00.000Z";
const row = (id: string, threadId: string | null = null): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `t-${id}`, status: "succeeded", createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null,
  threadId, entryId: "support", project: null
});
const connectionOf = (api: object) => ({ call: <T,>(work: (client: never) => Promise<T>) => work(api as never), get info() { return {}; } });
const feedback = (key: string, comment: string | null, value: boolean | null = null) => ({
  id: `fb_${key}`, key, value, score: null, comment, source: "studio", actor: "nikhil", createdAt: CREATED
});
const settle = async (host: ActionHost, rounds = 8) => { for (let i = 0; i < rounds; i++) await host.settle(); };

let host: ActionHost | undefined;
let seen: ReadonlyMap<string, unknown> = new Map();
let titles: ReadonlyMap<string, string> = new Map();
afterEach(() => { host?.unmount(); host = undefined; vi.clearAllMocks(); h.epoch = 0; });

describe("reviewed list", () => {
  const api = (fail: boolean) => ({
    annotationQueues: { listItems: async () => ({ items: [{ id: "item_1", runId: "run_aaaa1111", status: "done" }] }) },
    getRun: async () => ({ ...row("run_aaaa1111", "thread-1"), steps: [], output: null }),
    getThread: async () => ({ id: "thread-1", name: "Shipping question" }),
    listRunFeedback: async () => { if (fail) throw new Error("down"); return { feedback: [feedback("thumbs", null, true)] }; }
  });

  it("says a failed read could not be read, offers Try again", async () => {
    let fail = true;
    h.connection = connectionOf({ ...api(true), listRunFeedback: async () => { if (fail) throw new Error("down"); return { feedback: [feedback("thumbs", null, true)] }; } });
    host = new ActionHost(() => <ReviewedList queueId="queue_1" refresh={0} />);
    await settle(host);
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain("Could not read this review");
    fail = false;
    click(host, "reviewer-reviewed-retry");
    await settle(host);
    expect(renderToStaticMarkup(host.tree)).not.toContain("Could not read this review");
  });

  it("titles the row from its thread, names Reopen after the run and passes the thread id", async () => {
    h.connection = connectionOf(api(false));
    host = new ActionHost(() => <ReviewedList queueId="queue_1" refresh={0} />);
    await settle(host);
    expect(renderToStaticMarkup(host.tree)).toContain("Shipping question");
    const reopen = controls(host.tree, "reviewer-reopen")[0]!;
    expect((reopen.props as { "aria-label"?: string })["aria-label"]).toBe("Reopen Shipping question");
    click(host, "reviewer-reopen");
    expect(h.openDrawer).toHaveBeenCalledWith("audit", undefined, "run_aaaa1111", "thread-1");
  });
});

describe("run assistants after a connection change", () => {
  it("keeps reading the new connection's queue when old reads finish", async () => {
    const ids = ["r1", "r2", "r3", "r4", "r5", "r6"];
    const gates: Array<() => void> = [];
    const view = (id: string) => ({ ...row(id), steps: [], output: null, preset: { id: "p", name: "Alpha", version: 1 } });
    const slow = connectionOf({ getRun: (id: string) => new Promise((resolve) => { gates.push(() => resolve(view(id))); }) });
    const fast = connectionOf({ getRun: async (id: string) => view(id) });
    const runs = ids.map((id) => row(id));
    const Probe = () => { seen = useRunAssistants(runs); return null; };
    h.connection = slow;
    host = new ActionHost(() => <Probe />);
    await settle(host);
    h.connection = fast;
    host.render();
    await settle(host, 20);
    gates.forEach((open) => open());
    await settle(host, 20);
    expect([...seen.keys()].sort()).toEqual(ids);
  });
});

describe("kept project without storage", () => {
  it("falls back to memory when storage throws", () => {
    const broken = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } };
    vi.stubGlobal("window", { localStorage: broken });
    try {
      keepProject("entry-no-storage", "Support");
      expect(readKeptProject("entry-no-storage")).toBe("Support");
      keepProject("entry-no-storage", "");
      expect(readKeptProject("entry-no-storage")).toBe("");
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("run titles after failed reads", () => {
  it("retries on a new epoch without looping, and refreshes the thread name", async () => {
    let up = false, name = "Shipping question", reads = 0;
    h.connection = connectionOf({
      getThread: async () => { reads++; if (!up) throw new Error("down"); return { id: "thread-1", name }; },
      getRun: async () => { reads++; throw new Error("down"); }
    });
    const runs = [row("run_zzzz9999", "thread-1")];
    const Probe = () => { titles = useRunRowTitles(runs); return null; };
    host = new ActionHost(() => <Probe />);
    await settle(host);
    expect(titles.has("run_zzzz9999")).toBe(false);
    const after = reads;
    await settle(host);
    expect(reads).toBe(after);
    up = true; h.epoch = 1; host.render();
    await settle(host);
    expect(titles.get("run_zzzz9999")).toBe("Shipping question");
    name = "Renamed"; h.epoch = 2; host.render();
    await settle(host);
    expect(titles.get("run_zzzz9999")).toBe("Renamed");
  });
});
