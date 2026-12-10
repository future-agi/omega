// A conversation's metadata panel with nothing to list says why when metadata exists elsewhere: the caller's metadata
// went with the conversation's first run (a run start sends it on the run, not the conversation), which the panel then
// shows from that run's request; or the conversation holds only the server's own record of stamped keys, which is not
// shown. A conversation with no metadata at all still says "No metadata.". Deterministic component interactions, with
// the run read stubbed; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { STAMP_KEY } from "./thread-metadata.js";
import { ThreadMetadata } from "./ThreadMetadata.js";

const reads = vi.hoisted(() => ({ values: new Map<string, unknown>(), asked: [] as string[] }));
vi.mock("react", async (original) => {
  const hooked = (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>());
  let made = 0;
  return { ...hooked, useId: () => hooked.useState(() => `:r${String(++made)}:`)[0] };
});
vi.mock("../app/hooks.js", () => ({
  useLoad: (key: string) => {
    reads.asked.push(key);
    return reads.values.has(key) ? { state: "ready", value: reads.values.get(key) } : { state: "loading" };
  }
}));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: () => null }));

const thread = (metadata: StudioThread["metadata"], runs: readonly string[] = []): StudioThread => ({
  id: "thread_1", name: "Thread", entryId: "support", metadata, status: "idle",
  runs: runs.map((id) => ({ id, status: "succeeded", toolCallWaiting: false })), runCount: runs.length, lastRunId: runs.at(-1) ?? null,
  lastRunStatus: runs.length === 0 ? null : "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z"
});
let host: ActionHost | undefined;
// The words as a reader sees them: tags dropped, the markup's escaped apostrophes and quotes read back.
const text = () => renderToStaticMarkup(host!.tree).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const mount = async (shown: StudioThread) => {
  host = new ActionHost(() => <ThreadMetadata thread={shown} save={() => Promise.resolve()} close={() => undefined} />);
  await host.settle();
};
beforeEach(() => { vi.stubGlobal("document", { getElementById: () => ({ focus: () => undefined }) }); });
afterEach(() => { host?.unmount(); host = undefined; reads.values.clear(); reads.asked.length = 0; vi.unstubAllGlobals(); });

describe("a conversation's metadata panel with nothing to list", () => {
  it("shows the metadata its first run was started with, and says that is where it is", async () => {
    reads.values.set("run-request:run_1", { id: "run_1", request: { metadata: { source: "billing-sync", userId: "u_42" } } });
    await mount(thread({ [STAMP_KEY]: [] }, ["run_1", "run_2"]));
    const said = text();
    expect(said).toContain("No metadata on this conversation. Its first run was started with this metadata:");
    expect(said).toContain("source");
    expect(said).toContain("billing-sync");
    expect(said).toContain("userId");
    expect(said).not.toContain("No metadata.");
    expect(reads.asked).not.toContain("run-request:run_2");
  });

  it("says the server's own record is not shown when the conversation holds only that", async () => {
    reads.values.set("run-request:run_1", { id: "run_1" });
    await mount(thread({ [STAMP_KEY]: [] }, ["run_1"]));
    expect(text()).toContain("No metadata of its own. It holds only the server's record of the keys it set, which is not shown.");
  });

  it("says the same with no run to read", async () => {
    await mount(thread({ [STAMP_KEY]: [] }));
    expect(text()).toContain("No metadata of its own. It holds only the server's record of the keys it set, which is not shown.");
    expect(reads.asked).toEqual([]);
  });

  it("keeps saying No metadata. when there is none anywhere", async () => {
    await mount(thread({}));
    expect(text()).toContain("No metadata.");
    reads.values.set("run-request:run_1", { id: "run_1", request: { input: "hello" } });
    host?.unmount();
    await mount(thread({}, ["run_1"]));
    expect(text()).toContain("No metadata.");
  });

  it("lists the conversation's own metadata and reads no run", async () => {
    await mount(thread({ team: "a" }, ["run_1"]));
    expect(text()).toContain("team");
    expect(reads.asked).toEqual([]);
  });
});
